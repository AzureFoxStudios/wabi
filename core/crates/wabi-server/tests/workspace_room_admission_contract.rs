//! Real adapter encodings must pass the shared database workspace admission.
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use wabi_server::adapter::WdbAdapter;
use wabidb::{
    domain::{ChannelKind, IncidentUpdate},
    engine::{wabi_store::WabiStore, WabiDbConfig},
    error::WabiError,
    projections::{forum::ForumProjection, incidents::IncidentProjection, room_placement},
    command::{CommandCommit, EventToWrite},
    store::ProjectionState,
};

fn config(path: &std::path::Path) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(path.into(), [0xA5; 32]);
    config.allow_init = true;
    config
}

async fn place(store: &WdbAdapter, room: &str, owner: &str) {
    let state = store.engine().projection_state();
    let epoch = room_placement::decode(&state.get(room_placement::INDEX, room.as_bytes()).unwrap().unwrap())
        .unwrap()
        .epoch
        + 1;
    let stream = room_placement::stream_id(room);
    store
        .engine()
        .run_command(CommandCommit {
            caller_user_id: 0,
            command_name: "test_placement".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            events: vec![EventToWrite {
                event_type: room_placement::EVENT.into(),
                stream_id: stream,
                payload: serde_json::to_vec(&room_placement::RoomPlacementRecord {
                    schema_version: 1,
                    channel_id: room.into(),
                    epoch,
                    owner_node_id: owner.into(),
                    replica_node_ids: vec![],
                })
                .unwrap(),
            }],
        })
        .await
        .unwrap();
}

fn rows(state: &ProjectionState) -> Vec<(String, Vec<u8>, Vec<u8>)> {
    let mut result = Vec::new();
    for index in ["forum_posts", "incidents"] {
        state.for_each(index, |key, value| {
            result.push((index.into(), key.to_vec(), value.to_vec()))
        }).unwrap();
    }
    result.sort();
    result
}

#[tokio::test]
async fn forum_and_incident_adapters_keep_local_workflows_and_refuse_remote_mutations() {
    let dir = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open_with_config_and_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    let forum = store
        .create_channel("Forum", ChannelKind::Forum, 1, false)
        .await
        .unwrap();
    let incident_room = store
        .create_channel("Incidents", ChannelKind::Incident, 1, false)
        .await
        .unwrap();
    let thread = store
        .create_forum_thread(&forum, "Question", 1, Some("Title"), None, None)
        .await
        .unwrap();
    let post = store
        .create_forum_post(&forum, &thread, "Reply", 1, None)
        .await
        .unwrap();
    store
        .update_forum_post(&forum, &thread, &post, "Edited reply", 1, None, None, None)
        .await
        .unwrap();
    store
        .vote_forum_post(&forum, &thread, &post, "up", 1)
        .await
        .unwrap();
    store
        .mark_forum_solution(&forum, &thread, &post, 1)
        .await
        .unwrap();
    store
        .update_forum_thread_meta(
            &forum,
            &thread,
            "New title",
            &["tag".into()],
            Some("help"),
            1,
        )
        .await
        .unwrap();
    let state = store.engine().projection_state();
    let accepted = ForumProjection::get_post(&state, &forum, &thread, &post)
        .unwrap()
        .unwrap();
    assert_eq!(accepted.body, "Edited reply");
    assert_eq!(accepted.votes_up, 1);
    assert!(accepted.is_solution);
    assert_eq!(
        ForumProjection::get_post(&state, &forum, &thread, &thread)
            .unwrap()
            .unwrap()
            .title,
        "New title"
    );
    let incident = store
        .create_incident(&incident_room, "Issue", "Details", "low", 1)
        .await
        .unwrap();
    store
        .update_incident(
            &incident_room,
            &incident,
            IncidentUpdate {
                title: Some("Updated issue".into()),
                severity: Some("high".into()),
                assigned_user_id: Some(Some(1)),
                ..IncidentUpdate::default()
            },
            1,
        )
        .await
        .unwrap();
    store
        .resolve_incident(&incident_room, &incident, 1)
        .await
        .unwrap();
    let accepted = IncidentProjection::get_incident(&state, &incident_room, &incident)
        .unwrap()
        .unwrap();
    assert_eq!(accepted.title, "Updated issue");
    assert_eq!(accepted.status, "resolved");
    assert!(accepted.resolved_at_micros.is_some());

    place(&store, &forum, "site-b").await;
    place(&store, &incident_room, "site-b").await;
    let before = store.engine().applied_commit_seq();
    let expected = rows(&state);
    assert!(store
        .create_forum_thread(&forum, "Must refuse", 1, None, None, None)
        .await
        .is_err());
    assert!(store
        .create_forum_post(&forum, &thread, "Must refuse", 1, None)
        .await
        .is_err());
    assert!(store
        .update_forum_post(&forum, &thread, &post, "Must refuse", 1, None, None, None)
        .await
        .is_err());
    assert!(store
        .vote_forum_post(&forum, &thread, &post, "down", 1)
        .await
        .is_err());
    assert!(store
        .mark_forum_solution(&forum, &thread, &thread, 1)
        .await
        .is_err());
    assert!(store
        .update_forum_thread_meta(&forum, &thread, "Must refuse", &[], None, 1)
        .await
        .is_err());
    assert!(store
        .delete_forum_post(&forum, &thread, &post, 1)
        .await
        .is_err());
    assert!(store
        .create_incident(&incident_room, "Must refuse", "Details", "low", 1)
        .await
        .is_err());
    assert!(store
        .update_incident(
            &incident_room,
            &incident,
            IncidentUpdate { title: Some("Must refuse".into()), ..IncidentUpdate::default() },
            1,
        )
        .await
        .is_err());
    assert!(store
        .resolve_incident(&incident_room, &incident, 1)
        .await
        .is_err());
    assert_eq!(store.engine().applied_commit_seq(), before);
    assert_eq!(rows(&state), expected);

    place(&store, &forum, "site-a").await;
    store
        .delete_forum_post(&forum, &thread, &post, 1)
        .await
        .unwrap();
    assert!(
        ForumProjection::get_post(&state, &forum, &thread, &post)
            .unwrap()
            .unwrap()
            .is_deleted
    );
    let watermark = store.engine().applied_commit_seq();
    let expected = rows(&state);
    drop(state);
    drop(store);
    let reopened = writer_drain::retry(
        || WdbAdapter::open_with_config_and_node_id(config(dir.path()), "site-a".into()),
        |error| matches!(error, wabidb::error::WabiError::AlreadyRunning),
    )
    .await
    .unwrap();
    assert_eq!(reopened.engine().applied_commit_seq(), watermark);
    assert_eq!(rows(&reopened.engine().projection_state()), expected);
    assert!(reopened.engine().is_healthy());
}

/// Each change reads the incident and writes it back whole. Two at the same moment must
/// not undo each other, and when it was over is the first time, until it is open again.
#[tokio::test]
async fn changes_of_one_incident_at_the_same_moment_all_hold() {
    let dir = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open_with_config_and_node_id(config(dir.path()), "site-a".into()).await.unwrap();
    let room = store.create_channel("Incidents", ChannelKind::Incident, 1, false).await.unwrap();
    let incident = store.create_incident(&room, "Stairs", "By the door", "low", 1).await.unwrap();
    let change = |change: IncidentUpdate| store.update_incident(&room, &incident, change, 2);
    let (title, severity, person, over) = tokio::join!(
        change(IncidentUpdate { title: Some("Wet stairs".into()), ..IncidentUpdate::default() }),
        change(IncidentUpdate { severity: Some("high".into()), ..IncidentUpdate::default() }),
        change(IncidentUpdate { assigned_user_id: Some(Some(7)), ..IncidentUpdate::default() }),
        store.resolve_incident(&room, &incident, 3),
    );
    for done in [title, severity, person, over] {
        done.unwrap();
    }
    let now = || IncidentProjection::get_incident(store.engine().projection_state(), &room, &incident).unwrap().unwrap();
    let all = now();
    assert_eq!((all.title.as_str(), all.description.as_str(), all.severity.as_str()), ("Wet stairs", "By the door", "high"));
    assert_eq!((all.assigned_user_id, all.status.as_str()), (Some(7), "resolved"));
    assert!(all.resolved_at_micros.is_some());

    let status = |status: &str| IncidentUpdate { status: Some(status.into()), ..IncidentUpdate::default() };
    change(status("resolved")).await.unwrap();
    assert_eq!(now().resolved_at_micros, all.resolved_at_micros, "said again, it is not over a second time");
    change(status("open")).await.unwrap();
    assert_eq!((now().status.as_str(), now().resolved_at_micros), ("open", None));
    change(status("resolved")).await.unwrap();
    assert!(now().resolved_at_micros > all.resolved_at_micros);

    for missing in [
        store.update_incident(&room, "nobody-reported-this", status("resolved"), 2).await,
        store.resolve_incident(&room, "nobody-reported-this", 2).await,
    ] {
        assert!(matches!(missing, Err(WabiError::NotFound { .. })), "{missing:?}");
    }
    assert_eq!(store.list_incidents(&room).await.unwrap().len(), 1, "a change makes no incident out of nothing");
}
