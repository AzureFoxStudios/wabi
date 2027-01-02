use super::*;
use crate::{
    projections::workspace_writes::tests::{copy, events, guard, legacy_task_events, placement},
    command::{CommandCommit, EventToWrite, RoomOwnerPrecondition},
};

const INDEXES: [&str; 17] = [
    "wiki_pages",
    "wiki_revisions",
    "forum_posts",
    "forum_votes",
    "incidents",
    "gallery_works",
    "gallery_feedback",
    "project_tasks",
    "project_task_history",
    "project_decisions",
    "project_reviews",
    "project_handovers",
    "project_rules",
    "meetings",
    "meeting_answers",
    "meeting_questions",
    "meeting_hours",
    "project_runs",
    "project_workers",
];

fn config(path: &std::path::Path) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(path.into(), [0xA6; 32]);
    config.allow_init = true;
    config
}

fn command(events: Vec<EventToWrite>, condition: Option<RoomOwnerPrecondition>) -> CommandCommit {
    CommandCommit {
        caller_user_id: 1,
        command_name: "workspace_admission_test".into(),
        idempotency_key: None,
        room_owner_precondition: condition,
        events,
        essential: true,
    }
}

async fn place(engine: &WabiDbEngine, room: &str, owner: &str, epoch: u64) {
    let event = placement(room, owner, epoch);
    engine
        .run_command(command(vec![event], None))
        .await
        .unwrap();
}

fn rows(state: &ProjectionState) -> Vec<(String, Vec<u8>, Vec<u8>)> {
    let mut rows = Vec::new();
    for index in INDEXES {
        state.for_each(index, |key, value| {
            rows.push((index.into(), key.to_vec(), value.to_vec()))
        }).unwrap();
    }
    rows.sort();
    rows
}

fn assert_refused(error: WabiError) {
    assert!(
        matches!(error, WabiError::Validation { command, .. } if command == "room_owner_precondition")
    );
}

#[tokio::test]
async fn all_workspace_events_refuse_raw_remote_and_unrelated_admission_without_commits() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    place(&engine, "ch_local", "site-a", 1).await;
    place(&engine, "ch_remote", "site-b", 1).await;
    let before = engine.applied_commit_seq();
    let initial = rows(&engine.projection_state());
    for event in events("ch_remote")
        .into_iter()
        .chain(legacy_task_events("ch_remote"))
    {
        let mut remote = guard("ch_remote");
        remote.owner_node_id = "site-b".into();
        for condition in [None, Some(remote), Some(guard("ch_local"))] {
            assert_refused(
                engine
                    .run_command(command(vec![copy(&event)], condition))
                    .await
                    .unwrap_err(),
            );
        }
        // A valid local condition and matching local stream cannot conceal
        // a foreign room embedded in the workspace payload.
        let mut disguised = copy(&event);
        disguised.stream_id = "ch_local".into();
        assert_refused(
            engine
                .run_command(command(vec![disguised], Some(guard("ch_local"))))
                .await
                .unwrap_err(),
        );
        assert_eq!(engine.applied_commit_seq(), before);
        assert_eq!(rows(&engine.projection_state()), initial);
    }
    for event in events("ch_local")
        .into_iter()
        .chain(legacy_task_events("ch_local"))
    {
        let mut malformed = copy(&event);
        malformed.payload.clear();
        assert_refused(
            engine
                .run_command(command(vec![malformed], Some(guard("ch_local"))))
                .await
                .unwrap_err(),
        );
    }
    assert_eq!(engine.applied_commit_seq(), before);
    assert_eq!(rows(&engine.projection_state()), initial);
    assert!(engine.is_healthy());
}

#[tokio::test]
async fn all_workspace_events_accept_local_and_legacy_writes_and_stay_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    place(&engine, "ch_local", "site-a", 1).await;
    for (room, condition) in [("ch_local", Some(guard("ch_local"))), ("ch_legacy", None)] {
        for event in events(room).into_iter().chain(legacy_task_events(room)) {
            engine
                .run_command(command(vec![event], condition.clone()))
                .await
                .unwrap();
        }
    }
    let before = engine.applied_commit_seq();
    let expected = rows(&engine.projection_state());
    assert_eq!(engine.applied_commit_seq(), 71); // One placement plus 2 × (33 events + 2 legacy task encodings).
    for index in INDEXES {
        assert!(engine.projection_state().index_len(index).unwrap() >= 2, "{index}");
    }
    assert!(engine.is_healthy());
    drop(engine);
    let reopened = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into()).await.unwrap();
    assert_eq!(reopened.applied_commit_seq(), before);
    assert_eq!(rows(&reopened.projection_state()), expected);
    assert!(reopened.is_healthy());
}

#[tokio::test]
async fn queued_workspace_writes_recheck_the_earlier_applied_placement() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    place(&engine, "ch_a", "site-a", 1).await;
    // Sent together: the placement comes first, so both writes must meet it.
    let write = |events, condition| engine.run_command(command(events, condition));
    let (moved, stale, unguarded) = tokio::join!(
        write(vec![placement("ch_a", "site-b", 2)], None),
        write(vec![events("ch_a").remove(0)], Some(guard("ch_a"))),
        write(vec![events("ch_a").remove(0)], None),
    );
    let moved = moved.unwrap();
    assert_refused(stale.unwrap_err());
    assert_refused(unguarded.unwrap_err());
    assert_eq!(engine.applied_commit_seq(), moved.commit_seq);
    assert_eq!(engine.applied_commit_seq(), 2);
    assert!(rows(&engine.projection_state()).is_empty());
    place(&engine, "ch_a", "site-a", 3).await;
    let mut current = guard("ch_a");
    current.expected_epoch = Some(3);
    engine
        .run_command(command(vec![events("ch_a").remove(0)], Some(current)))
        .await
        .unwrap();
    assert_eq!(engine.applied_commit_seq(), 4);
    assert_eq!(engine.projection_state().index_len("wiki_pages").unwrap(), 1);
    assert!(engine.is_healthy());
}

#[tokio::test]
async fn mixed_placement_and_workspace_writes_are_refused_as_whole_commands() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    for event in events("ch_a") {
        for mixed in [
            vec![placement("ch_a", "site-a", 1), copy(&event)],
            vec![event, placement("ch_a", "site-a", 1)],
        ] {
            assert_refused(
                engine
                    .run_command(command(mixed, None))
                    .await
                    .unwrap_err(),
            );
        }
    }
    let mut unplaced = guard("ch_a");
    unplaced.expected_epoch = None;
    for event in events("ch_b") {
        // The first event has a valid unplaced local condition. The second
        // room cannot inherit it, and neither event may reach durability.
        let mixed = vec![events("ch_a").remove(0), event];
        assert_refused(
            engine
                .run_command(command(mixed, Some(unplaced.clone())))
                .await
                .unwrap_err(),
        );
    }
    assert_eq!(engine.applied_commit_seq(), 0);
    assert_eq!(engine.applied_commit_seq(), 0);
    assert!(rows(&engine.projection_state()).is_empty());
    assert_eq!(engine.projection_state().index_len("room_placements").unwrap(), 0);
    assert!(engine.is_healthy());
}
