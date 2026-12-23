//! The counting version of core projections: what a start recounts, what it
//! keeps, and what offline inspection says about it. See `core_projections`.
use super::core_projections::{CoreMark, CORE_PROJECTIONS};
use super::offline_inspect::{inspect_frozen, InspectionLimits, InspectionReceipt};
use super::*;
use crate::format::record::RecordKind;
use crate::projections::forum::{self, ForumPostRecord, ForumProjection, VotePayload};
use crate::sequencer::types::{CommandCommit, EventToWrite};
use serde_json::{json, Value};
use std::path::Path;

const KEY: [u8; 32] = [0x5F; 32];
const ROOM: &str = "ch_forum";

async fn open(path: &Path) -> WabiDbEngine {
    let mut config = WabiDbConfig::new(path.into(), BootstrapSource::Provided(KEY));
    config.allow_init = true;
    crate::tests::reopen_after_drop(config, None).await.expect("the directory opens")
}

async fn stop(engine: WabiDbEngine, path: &Path) {
    drop(engine);
    drop(crate::tests::wait_for_stopped_engine(path).await);
}

async fn write(engine: &WabiDbEngine, event_type: &str, plaintext: Vec<u8>) -> u64 {
    engine.get_or_create_stream_key(ROOM).await.unwrap();
    let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
    engine
        .run_command(CommandCommit {
            room_owner_precondition: None,
            caller_user_id: 7,
            caller_device_id: "forum-test".into(),
            command_name: "forum_test".into(),
            idempotency_key: None,
            events: vec![EventToWrite {
                stream_id: ROOM.into(),
                event_type: event_type.into(),
                stream_kind: 6,
                record_kind: RecordKind::Event,
                plaintext,
            }],
            essential: true,
            response_tx,
        })
        .await
        .unwrap()
        .commit_seq
}

async fn thread(engine: &WabiDbEngine) -> String {
    let post = ForumPostRecord {
        post_id: String::new(),
        thread_id: String::new(),
        channel_id: ROOM.into(),
        author_user_id: 7,
        body: "made up".into(),
        created_at_micros: 1,
        edited_at_micros: None,
        is_deleted: false,
        is_thread_starter: true,
        title: "a thread".into(),
        tags: vec![],
        votes_up: 0,
        votes_down: 0,
        is_solution: false,
        category: None,
    };
    let seq = write(engine, "forum_thread_created", forum::encode_record(&post)).await;
    format!("post_{seq:x}")
}

async fn vote(engine: &WabiDbEngine, post: &str, voter: u64, direction: &str) {
    let payload = VotePayload {
        post_id: post.into(),
        thread_id: post.into(),
        channel_id: ROOM.into(),
        direction: direction.into(),
        actor_user_id: voter,
    };
    write(engine, "forum_post_voted", forum::encode_vote(&payload)).await;
}

fn score(engine: &WabiDbEngine, post: &str) -> (u64, u64) {
    let post = ForumProjection::get_post(&engine.projection_state(), ROOM, post, post).unwrap().unwrap();
    (post.votes_up, post.votes_down)
}

fn mark(engine: &WabiDbEngine) -> Option<CoreMark> {
    engine.projection_state().core_marks().get("forum").copied()
}

fn current(kept_saved_below: Option<u64>) -> Option<CoreMark> {
    Some(CoreMark { version: CORE_PROJECTIONS[0].version, kept_saved_below })
}

fn change_snapshot(path: &Path, change: impl FnOnce(&mut Value)) {
    let file = ProjectionState::snapshot_path(path);
    let mut value: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    change(&mut value);
    std::fs::write(&file, serde_json::to_vec(&value).unwrap()).unwrap();
}

fn rows<'a>(snapshot: &'a mut Value, index: &str) -> &'a mut Vec<Value> {
    snapshot["indexes"].as_array_mut().unwrap().iter_mut()
        .find(|entry| entry[0] == index).unwrap()[1].as_array_mut().unwrap()
}

/// As a build without counting versions leaves the file: it neither writes the
/// field nor any index it does not know.
fn as_an_older_build(path: &Path, counted: (u64, u64)) {
    change_snapshot(path, |snapshot| {
        snapshot.as_object_mut().unwrap().remove("core_projections");
        snapshot["indexes"].as_array_mut().unwrap().retain(|entry| entry[0] != "forum_votes");
        set_scores(snapshot, counted);
    });
}

fn set_scores(snapshot: &mut Value, (up, down): (u64, u64)) {
    for row in rows(snapshot, "forum_posts") {
        let mut post = forum::decode_record(&hex::decode(row["value"].as_str().unwrap()).unwrap()).unwrap();
        (post.votes_up, post.votes_down) = (up, down);
        row["value"] = json!(hex::encode(forum::encode_record(&post)));
    }
}

async fn inspect(path: &Path) -> Result<InspectionReceipt> {
    let indexed = crate::commit_index::batcher::read_all_entries(&path.join("global/commit-index")).unwrap();
    let seq = indexed.iter().map(|entry| entry.commit_seq).max().unwrap();
    let prefix = crate::replication::commit_prefix_fingerprint(&indexed, seq);
    inspect_frozen(path, &KEY, seq, &prefix, InspectionLimits::default()).await.map(|inspected| inspected.receipt)
}

/// A stopped directory with one thread: one vote up, one down, by two accounts.
async fn directory() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let post = thread(&engine).await;
    vote(&engine, &post, 11, "up").await;
    vote(&engine, &post, 12, "down").await;
    assert_eq!(score(&engine, &post), (1, 1));
    assert_eq!(mark(&engine), current(None), "a new directory is counted by this build");
    stop(engine, dir.path()).await;
    (dir, post)
}

/// The text of a snapshot without counting versions (a real one is in the
/// fixture `pre_versioning_records`). It loads, and a state without marks
/// still writes exactly that.
#[test]
fn a_snapshot_without_the_field_still_loads() {
    const OLDER: &str = r#"{"watermark":3,"indexes":[["wiki_pages",[{"key":"01ff","value":"02"}]]]}"#;
    let dir = tempfile::tempdir().unwrap();
    let file = ProjectionState::snapshot_path(dir.path());
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, OLDER).unwrap();
    let loaded = ProjectionState::load_snapshot_full(dir.path()).unwrap().unwrap();
    assert!(loaded.core_marks.is_empty());
    assert_eq!((loaded.watermark, loaded.state.get("wiki_pages", &[1, 255])), (3, Some(vec![2])));
    loaded.state.save_snapshot(dir.path()).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), OLDER);
}

#[tokio::test]
async fn scores_of_an_older_build_are_recounted_once_without_rewriting_the_snapshot_at_open() {
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (9, 4));
    let file = ProjectionState::snapshot_path(dir.path());
    let before = std::fs::read(&file).unwrap();

    let engine = open(dir.path()).await;
    assert_eq!(score(&engine, &post), (1, 1));
    assert_eq!(mark(&engine), current(None));
    assert_eq!(std::fs::read(&file).unwrap(), before, "open rewrote the snapshot");
    stop(engine, dir.path()).await;

    // Saved with the version, so the next start does not look at the log again.
    change_snapshot(dir.path(), |snapshot| set_scores(snapshot, (5, 5)));
    let engine = open(dir.path()).await;
    assert_eq!(score(&engine, &post), (5, 5), "recounted twice");
}

/// What the older build made of presses that this one counts once: two up by one
/// account, then up and down by another. After the recount, a restart, a lost
/// snapshot and a restored copy all give the same scores and voters.
#[tokio::test]
async fn repeated_presses_count_once_after_the_recount_and_stay_so() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let post = thread(&engine).await;
    for (voter, direction) in [(11, "up"), (11, "up"), (12, "up"), (12, "down")] {
        vote(&engine, &post, voter, direction).await;
    }
    let seen = |engine: &WabiDbEngine| {
        let votes = ForumProjection::votes_on(&engine.projection_state(), ROOM, &post, &post);
        (score(engine, &post), votes.into_iter().map(|vote| (vote.voter_user_id, vote.direction, vote.commit_seq)).collect::<Vec<_>>())
    };
    let right = ((1, 1), vec![(11, "up".to_string(), 2), (12, "down".to_string(), 5)]);
    assert_eq!(seen(&engine), right);
    stop(engine, dir.path()).await;

    as_an_older_build(dir.path(), (3, 1));
    let engine = open(dir.path()).await;
    assert_eq!(seen(&engine), right, "recounted");
    stop(engine, dir.path()).await;
    let engine = open(dir.path()).await;
    assert_eq!(seen(&engine), right, "restarted");
    stop(engine, dir.path()).await;
    assert_eq!(inspect(dir.path()).await.unwrap().projections_left_out, Vec::<String>::new());
    ProjectionState::remove_saved_projections_for_tests(dir.path());
    let engine = open(dir.path()).await;
    assert_eq!(seen(&engine), right, "from the log alone");
    stop(engine, dir.path()).await;

    // Back to the older build, which counts one more press its own way, drops
    // the field and keeps the voter rows it does not know; and here again.
    let engine = open(dir.path()).await;
    vote(&engine, &post, 11, "up").await;
    stop(engine, dir.path()).await;
    change_snapshot(dir.path(), |snapshot| {
        snapshot.as_object_mut().unwrap().remove("core_projections");
        set_scores(snapshot, (2, 1));
    });
    let engine = open(dir.path()).await;
    assert_eq!(seen(&engine), right, "after going back");
}

/// Commits after the saved watermark are in the recount as well.
#[tokio::test]
async fn a_recount_covers_the_commits_after_the_snapshot() {
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (9, 4));
    let file = ProjectionState::snapshot_path(dir.path());
    let older = std::fs::read(&file).unwrap();
    let engine = open(dir.path()).await;
    vote(&engine, &post, 13, "up").await;
    stop(engine, dir.path()).await;
    // As after a crash: the log went on, the snapshot is the old one.
    std::fs::write(&file, older).unwrap();
    let engine = open(dir.path()).await;
    assert_eq!(score(&engine, &post), (2, 1));
}

#[tokio::test]
async fn an_incomplete_log_keeps_the_saved_scores_and_says_so() {
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (9, 4));
    incomplete_log::record(dir.path(), 2).unwrap();
    let engine = open(dir.path()).await;
    assert_eq!(score(&engine, &post), (9, 4));
    assert_eq!(mark(&engine), current(Some(3)));
    vote(&engine, &post, 13, "up").await;
    assert_eq!(score(&engine, &post), (10, 4));
    stop(engine, dir.path()).await;
    let engine = open(dir.path()).await;
    assert_eq!((score(&engine, &post), mark(&engine)), ((10, 4), current(Some(3))));
    stop(engine, dir.path()).await;

    let receipt = inspect(dir.path()).await.unwrap();
    assert_eq!(receipt.projections_left_out.len(), 1);
    assert!(receipt.projections_left_out[0].contains("up to commit 3 were kept"), "{receipt:?}");
}

/// Whatever is wrong with the log, a recount never costs a post or a start.
#[tokio::test]
async fn a_log_that_does_not_give_back_the_saved_posts_keeps_them() {
    // A saved post that the log does not have.
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (9, 4));
    change_snapshot(dir.path(), |snapshot| {
        let rows = rows(snapshot, "forum_posts");
        let mut record = forum::decode_record(&hex::decode(rows[0]["value"].as_str().unwrap()).unwrap()).unwrap();
        record.post_id = "post_lost".into();
        record.thread_id = "post_lost".into();
        rows.push(json!({
            "key": hex::encode(forum::encode_key(ROOM, "post_lost", "post_lost")),
            "value": hex::encode(forum::encode_record(&record)),
        }));
    });
    let engine = open(dir.path()).await;
    assert_eq!((score(&engine, &post), score(&engine, "post_lost")), ((9, 4), (9, 4)));
    assert_eq!(mark(&engine), current(Some(3)));
    stop(engine, dir.path()).await;

    // Votes that the log does not have.
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let post = thread(&engine).await;
    stop(engine, dir.path()).await;
    as_an_older_build(dir.path(), (3, 0));
    let engine = open(dir.path()).await;
    assert_eq!((score(&engine, &post), mark(&engine)), ((3, 0), current(Some(1))));
    stop(engine, dir.path()).await;

    // A log with a damaged record below the snapshot, which an ordinary start never reads.
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (9, 4));
    let segment = std::fs::read_dir(dir.path().join("streams")).unwrap()
        .flat_map(|kind| std::fs::read_dir(kind.unwrap().path()).unwrap())
        .flat_map(|stream| std::fs::read_dir(stream.unwrap().path().join("events")).unwrap())
        .map(|file| file.unwrap().path())
        .find(|path| path.extension().is_some_and(|extension| extension == "wseg"))
        .unwrap();
    let mut bytes = std::fs::read(&segment).unwrap();
    let last = bytes.len() - 20;
    bytes[last] ^= 0xFF;
    std::fs::write(&segment, bytes).unwrap();
    let engine = open(dir.path()).await;
    assert_eq!((score(&engine, &post), mark(&engine)), ((9, 4), current(Some(3))));
}

/// An older build let an edit that raced a vote put the score back to 0, although
/// the log has the vote. That post is recounted too, and does not keep the
/// others from it.
#[tokio::test]
async fn a_saved_score_of_zero_is_recounted_as_well() {
    let (dir, post) = directory().await;
    as_an_older_build(dir.path(), (0, 0));
    let engine = open(dir.path()).await;
    assert_eq!((score(&engine, &post), mark(&engine)), ((1, 1), current(None)));
    stop(engine, dir.path()).await;
    assert_eq!(inspect(dir.path()).await.unwrap().projections_left_out, Vec::<String>::new());
}

/// Without a post there is nothing to count, not even over an incomplete log.
#[tokio::test]
async fn a_server_without_a_forum_post_needs_no_recount() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    write(&engine, "forum_post_voted", forum::encode_vote(&VotePayload {
        post_id: "gone".into(), thread_id: "gone".into(), channel_id: ROOM.into(), direction: "up".into(), actor_user_id: 11,
    })).await;
    stop(engine, dir.path()).await;
    change_snapshot(dir.path(), |snapshot| { snapshot.as_object_mut().unwrap().remove("core_projections"); });
    incomplete_log::record(dir.path(), 1).unwrap();
    let engine = open(dir.path()).await;
    assert_eq!(mark(&engine), current(None));
}

#[tokio::test]
async fn inspection_leaves_out_what_an_older_build_counted_and_says_so() {
    let (dir, _) = directory().await;
    assert_eq!(inspect(dir.path()).await.unwrap().projections_left_out, Vec::<String>::new());

    // Different scores of this version are damage, as before.
    change_snapshot(dir.path(), |snapshot| set_scores(snapshot, (9, 4)));
    let refused = inspect(dir.path()).await.unwrap_err().to_string();
    assert!(refused.contains("inspection replay differs from persisted projection"), "{refused}");

    // Of an older version, or of another one, they are expected.
    as_an_older_build(dir.path(), (9, 4));
    let receipt = inspect(dir.path()).await.unwrap();
    assert!(receipt.projections_left_out[0].starts_with("forum: not compared with the log; it was saved by an older build"), "{receipt:?}");
    change_snapshot(dir.path(), |snapshot| snapshot["core_projections"] = json!({"forum": {"version": 99}}));
    let receipt = inspect(dir.path()).await.unwrap();
    assert!(receipt.projections_left_out[0].contains("counting version 99"), "{receipt:?}");

    // Everything else in the snapshot is still compared.
    change_snapshot(dir.path(), |snapshot| {
        snapshot["indexes"].as_array_mut().unwrap().push(json!(["wiki_pages", [{"key": "01", "value": "02"}]]));
    });
    assert!(inspect(dir.path()).await.is_err());
}
