//! The power goes at any moment: every change that was answered is there after
//! the next start, no change is there by halves, and deleted text does not come
//! back. The disk of these tests keeps only what was fsynced (`fake_disk`).

use super::fake_disk::FakeDisk;
use super::{command, config, event, files_with, open};
use crate::engine::WabiDbEngine;
use crate::error::Result;
use crate::projections::message_lookup::tests::record;
use crate::projections::messages::{encode_record, MessageRecord, MessagesProjection};
use std::sync::Arc;

/// Every message goes to both rooms in one change.
const ROOMS: [&str; 2] = ["ch_a", "ch_b"];

fn text(n: usize) -> String {
    format!("<the text of message {n}>")
}

fn row(room: &str, n: usize, text: String) -> MessageRecord {
    MessageRecord { created_at_micros: n as i64, encrypted_body_ref: text, ..record(room, &format!("{room}-{n}")) }
}

/// Returns when the message is confirmed.
async fn send(engine: &WabiDbEngine, n: usize, text: String) -> Result<()> {
    let events = ROOMS.map(|room| event("message_created", room, encode_record(&row(room, n, text.clone()))));
    engine.run_command(command(events.into())).await.map(drop)
}

async fn delete(engine: &WabiDbEngine, n: usize) -> Result<()> {
    let events = ROOMS.map(|room| {
        let row = MessageRecord { is_deleted: true, ..row(room, n, text(n)) };
        event("message_deleted", room, encode_record(&row))
    });
    engine.run_command(command(events.into())).await.map(drop)
}

/// What happened to a message, each with how many fsyncs had finished then.
#[derive(Clone, Copy, Debug)]
struct Story {
    sent: usize,
    /// When the delete was asked for, and when it was answered.
    deleted: Option<(usize, usize)>,
}

/// Start on what a power cut left after `cut` fsyncs. The server must start,
/// tell the same story, and take a new message.
async fn check(left: FakeDisk, moment: &str, stories: &[Story], cut: usize) {
    let engine = match WabiDbEngine::open(config(left.path())).await {
        Ok(engine) => engine,
        Err(error) => panic!("{moment}: it does not start: {error}"),
    };
    for (n, story) in stories.iter().enumerate() {
        let [there, second] = ROOMS.map(|room| {
            MessagesProjection::get_message(engine.projection_state(), room, &format!("{room}-{n}"))
                .unwrap()
                .is_some_and(|row| !row.is_deleted)
        });
        assert_eq!(there, second, "{moment}: only half of a change to message {n} is there");
        match story.deleted {
            Some((_, answered)) if answered <= cut => {
                assert!(!there, "{moment}: message {n} was deleted, and is back");
                let mut found = files_with(left.path(), &text(n));
                // SQLite's index of its log. When the log begins with half an entry,
                // SQLite fills this file with whatever was in the memory of the
                // process. After a real power cut that is a new process, which never
                // had the text; here it is the one that sent it.
                found.retain(|file| !file.ends_with("wabi.sqlite3-shm"));
                assert!(found.is_empty(), "{moment}: the text of deleted message {n} is in {found:?}");
            }
            Some((asked, _)) if asked < cut => {}
            _ if story.sent <= cut => assert!(there, "{moment}: message {n} was confirmed, and is gone"),
            _ => {}
        }
    }
    if let Err(error) = send(&engine, 999, text(999)).await {
        panic!("{moment}: it takes no new message: {error}");
    }
}

/// Two runs with deletes in between, so that the log is emptied and begins
/// again. Then go back and cut the power after every fsync there was.
#[tokio::test]
async fn what_was_confirmed_survives_a_power_cut_between_any_two_fsyncs() {
    let disk = FakeDisk::new();
    let mut stories: Vec<Story> = Vec::new();
    for _run in 0..2 {
        let engine = open(disk.path()).await;
        for _ in 0..4 {
            let n = stories.len();
            send(&engine, n, text(n)).await.unwrap();
            stories.push(Story { sent: disk.fsyncs(), deleted: None });
            if n % 4 == 2 {
                let asked = disk.fsyncs();
                delete(&engine, n - 1).await.unwrap();
                stories[n - 1].deleted = Some((asked, disk.fsyncs()));
            }
        }
    }
    assert!(disk.fsyncs() > 12);
    for cut in 0..=disk.fsyncs() {
        check(disk.after_power_cut(cut), &disk.moment(cut), &stories, cut).await;
    }
}

/// Many messages at once, so that one fsync saves several changes, and one at a
/// time. Then go back and cut the power during every fsync there was, each time
/// with other parts of it saved.
#[tokio::test]
async fn what_was_confirmed_survives_a_power_cut_during_any_fsync() {
    let disk = Arc::new(FakeDisk::new());
    let engine = Arc::new(open(disk.path()).await);
    let mut stories: Vec<Story> = Vec::new();
    for burst in [12, 1, 1, 12] {
        let mut sending = tokio::task::JoinSet::new();
        for n in stories.len()..stories.len() + burst {
            let (disk, engine) = (disk.clone(), engine.clone());
            sending.spawn(async move {
                send(&engine, n, text(n)).await.unwrap();
                (n, disk.fsyncs())
            });
        }
        let mut sent = sending.join_all().await;
        sent.sort();
        stories.extend(sent.iter().map(|&(_, sent)| Story { sent, deleted: None }));
        let (n, asked) = (stories.len() - 1, disk.fsyncs());
        delete(&engine, n).await.unwrap();
        stories[n].deleted = Some((asked, disk.fsyncs()));
    }
    drop(engine);

    for n in 1..=disk.fsyncs() {
        let sectors = disk.sectors_changed(n);
        // Every combination of the first four sectors; the others follow them.
        // All of them saved is a finished fsync, which the test above covers.
        for saved in 0..(1_usize << sectors.min(4)).saturating_sub(1) {
            let left = disk.after_power_cut_during(n, |sector| saved >> (sector % 4) & 1 == 1);
            let moment = format!("{}, sectors {saved:b}", disk.moment(n)).replace("after", "during");
            // Its own fsync did not finish.
            check(left, &moment, &stories, n - 1).await;
        }
    }
}

/// Large messages: the log is folded into the file by another thread while more
/// is being saved.
#[tokio::test]
async fn a_power_cut_while_the_log_is_folded_into_the_file_loses_nothing() {
    let disk = FakeDisk::new();
    let engine = open(disk.path()).await;
    let mut stories = Vec::new();
    for n in 0..12 {
        // Four copies of this are more than a megabyte; at four megabytes the
        // folding begins.
        let long = format!("{}{}", text(n), "x".repeat(300_000));
        send(&engine, n, long).await.unwrap();
        stories.push(Story { sent: disk.fsyncs(), deleted: None });
    }
    drop(engine);
    for cut in 0..=disk.fsyncs() {
        check(disk.after_power_cut(cut), &disk.moment(cut), &stories, cut).await;
    }
}

/// The disk says no in the moment of saving. Nobody can know then what reached
/// it, so nothing more is written, and the next start finds out.
#[tokio::test]
async fn a_disk_that_fails_stops_the_writing_and_loses_nothing_confirmed() {
    let disk = FakeDisk::new();
    let engine = open(disk.path()).await;
    send(&engine, 0, text(0)).await.unwrap();
    let confirmed = disk.fsyncs();
    disk.fail();
    let failed = send(&engine, 1, text(1)).await.unwrap_err().to_string();
    assert!(failed.contains("nobody can say whether this was saved"), "{failed}");
    let later = send(&engine, 2, text(2)).await.unwrap_err().to_string();
    assert!(later.contains("takes no changes until the next start"), "{later}");
    assert!(!engine.is_healthy());
    let why = engine.halt_reason().unwrap();
    assert!(why.contains("the disk failed"), "{why}");
    let there = MessagesProjection::get_message(engine.projection_state(), "ch_a", "ch_a-0").unwrap();
    assert!(there.is_some(), "it can still be read");
    drop(engine);
    let stories = [Story { sent: confirmed, deleted: None }];
    check(disk.after_power_cut(disk.fsyncs()), "after the disk failed", &stories, confirmed).await;
}
