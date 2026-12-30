use super::*;
use crate::{
    projections::{
        message_lookup::{self, tests::record},
        messages::{encode_record, ChannelMessagesCleared, MessageRecord},
        reactions::{self, Reaction},
        room_placement::{self, RoomPlacementRecord},
    },
    command::{CommandCommit, EventToWrite, RoomOwnerPrecondition},
};

fn config(path: &std::path::Path) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(path.into(), [0xA9; 32]);
    config.allow_init = true;
    config
}

fn event(kind: &str, stream: &str, payload: Vec<u8>) -> EventToWrite {
    EventToWrite {
        event_type: kind.into(),
        stream_id: stream.into(),
        payload,
    }
}

fn command(events: Vec<EventToWrite>, condition: Option<RoomOwnerPrecondition>) -> CommandCommit {
    CommandCommit {
        caller_user_id: 1,
        command_name: "message_admission_test".into(),
        idempotency_key: None,
        room_owner_precondition: condition,
        events,
        essential: true,
    }
}

fn reaction(id: &str) -> Reaction {
    Reaction {
        message_id: id.into(),
        user_id: 1,
        reaction_type: "thumbsup".into(),
        created_at_micros: 1,
        key_id: "v0".into(),
    }
}

fn guard(room: &str, owner: &str) -> RoomOwnerPrecondition {
    RoomOwnerPrecondition {
        channel_id: room.into(),
        owner_node_id: owner.into(),
        expected_epoch: Some(1),
    }
}

/// Commands that wait together are applied in one step, one after the other:
/// each sees what the ones before it did, and a refused one leaves nothing.
#[tokio::test]
async fn a_waiting_command_sees_the_message_of_the_one_before_it() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open(config(dir.path())).await.unwrap();
    let row = record("ch_a", "msg_a");
    let write = |kind, stream, payload| engine.run_command(command(vec![event(kind, stream, payload)], None));
    let (created, rebound, reacted) = tokio::join!(
        write("message_created", "ch_a", encode_record(&row)),
        write("message_created", "ch_b", encode_record(&record("ch_b", "msg_a"))),
        write("reaction_added", "reactions:msg_a", reactions::encode_reaction(&reaction("msg_a"))),
    );
    assert_eq!(created.unwrap().commit_seq, 1);
    assert!(
        matches!(rebound, Err(WabiError::Validation { command, .. }) if command == "room_owner_precondition")
    );
    assert_eq!(reacted.unwrap().commit_seq, 2, "the refused one took no number");
    let check = |engine: &WabiDbEngine| {
        let state = engine.projection_state();
        assert_eq!(engine.applied_commit_seq(), 2);
        assert_eq!(message_lookup::get(state, "msg_a").unwrap(), Some(row.clone()));
        assert_eq!(
            reactions::ReactionsProjection::list_reactions(state, "msg_a").unwrap(),
            vec![reaction("msg_a")]
        );
    };
    check(&engine);
    drop(engine);
    check(&WabiDbEngine::open(config(dir.path())).await.unwrap());
}

/// It was on its way when the message was deleted, and would bring the text back.
#[tokio::test]
async fn a_deleted_message_cannot_be_edited() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open(config(dir.path())).await.unwrap();
    let row = record("ch_a", "msg_a");
    let write = |kind, row: &MessageRecord| engine.run_command(command(vec![event(kind, "ch_a", encode_record(row))], None));
    write("message_created", &row).await.unwrap();
    write("message_edited", &row).await.unwrap();
    write("message_deleted", &MessageRecord { is_deleted: true, ..row.clone() }).await.unwrap();
    let left = message_lookup::get(engine.projection_state(), "msg_a").unwrap();
    let refused = write("message_edited", &row).await.unwrap_err();
    assert!(refused.to_string().contains("a deleted message cannot be edited"), "{refused}");
    assert_eq!(message_lookup::get(engine.projection_state(), "msg_a").unwrap(), left);
    assert_eq!(engine.applied_commit_seq(), 3);
}

#[tokio::test]
async fn durable_message_writes_cannot_omit_or_substitute_an_actual_room_guard() {
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open_with_node_id(config(dir.path()), "site-a".into())
        .await
        .unwrap();
    let row = record("ch_actual", "msg_a");
    engine
        .run_command(
            command(
                vec![event("message_created", "ch_actual", encode_record(&row))],
                None,
            ),
        )
        .await
        .unwrap();
    for (room, owner) in [("ch_actual", "site-b"), ("ch_other", "site-a")] {
        let stream = room_placement::stream_id(room);
        engine
            .run_command(
                command(
                    vec![event(
                        room_placement::EVENT,
                        &stream,
                        serde_json::to_vec(&RoomPlacementRecord {
                            schema_version: 1,
                            channel_id: room.into(),
                            epoch: 1,
                            owner_node_id: owner.into(),
                            replica_node_ids: vec![],
                        })
                        .unwrap(),
                    )],
                    None,
                ),
            )
            .await
            .unwrap();
    }
    let before = engine.applied_commit_seq();
    let payloads = [
        (
            "message_created",
            "ch_actual",
            encode_record(&record("ch_actual", "msg_new")),
        ),
        ("message_edited", "ch_actual", encode_record(&row)),
        ("message_deleted", "ch_actual", encode_record(&row)),
        (
            "channel_messages_cleared",
            "ch_actual",
            serde_json::to_vec(&ChannelMessagesCleared {
                channel_id: "ch_actual".into(),
                cleared_at_micros: 2,
            })
            .unwrap(),
        ),
        (
            "reaction_added",
            "reactions:msg_a",
            reactions::encode_reaction(&reaction("msg_a")),
        ),
        (
            "reaction_removed",
            "reactions:msg_a:thumbsup:removed",
            reactions::encode_reaction(&reaction("msg_a")),
        ),
    ];
    for (kind, stream, payload) in payloads {
        for condition in [
            None,
            Some(guard("ch_other", "site-a")),
            Some(guard("ch_actual", "site-a")),
            Some(guard("ch_actual", "site-b")),
        ] {
            let error = engine
                .run_command(command(vec![event(kind, stream, payload.clone())], condition))
                .await
                .unwrap_err();
            assert!(
                matches!(error, WabiError::Validation { command, .. } if command == "room_owner_precondition"),
                "{kind}"
            );
        }
    }
    for placement_first in [false, true] {
        let placement = event(
            room_placement::EVENT,
            &room_placement::stream_id("ch_other"),
            serde_json::to_vec(&RoomPlacementRecord {
                schema_version: 1,
                channel_id: "ch_other".into(),
                epoch: 2,
                owner_node_id: "site-b".into(),
                replica_node_ids: vec![],
            })
            .unwrap(),
        );
        let write = event(
            "message_created",
            "ch_other",
            encode_record(&record("ch_other", "msg_other")),
        );
        let events = if placement_first {
            vec![placement, write]
        } else {
            vec![write, placement]
        };
        let error = engine
            .run_command(command(events, Some(guard("ch_other", "site-a"))))
            .await
            .unwrap_err();
        assert!(
            matches!(error, WabiError::Validation { command, .. } if command == "room_owner_precondition")
        );
    }
    assert_eq!(engine.applied_commit_seq(), before);
    assert_eq!(
        message_lookup::get(&engine.projection_state(), "msg_a").unwrap(),
        Some(row)
    );
    assert_eq!(
        message_lookup::get(&engine.projection_state(), "msg_new").unwrap(),
        None
    );
    assert_eq!(engine.projection_state().index_len("reactions").unwrap(), 0);
    assert_eq!(
        message_lookup::get(&engine.projection_state(), "msg_other").unwrap(),
        None
    );
    assert!(engine.is_healthy());
}

#[tokio::test]
async fn removed_reaction_stays_removed_after_a_restart() {
    let list = |engine: &WabiDbEngine| {
        reactions::ReactionsProjection::list_reactions(&engine.projection_state(), "msg_a")
            .unwrap()
    };
    let dir = tempfile::tempdir().unwrap();
    let engine = WabiDbEngine::open(config(dir.path())).await.unwrap();
    for (kind, stream, payload) in [
        (
            "message_created",
            "ch_a",
            encode_record(&record("ch_a", "msg_a")),
        ),
        (
            "reaction_added",
            "reactions:msg_a",
            reactions::encode_reaction(&reaction("msg_a")),
        ),
    ] {
        engine
            .run_command(command(vec![event(kind, stream, payload)], None))
            .await
            .unwrap();
    }
    assert_eq!(list(&engine), vec![reaction("msg_a")]);

    engine
        .run_command(
            command(
                vec![event(
                    "reaction_removed",
                    "reactions:msg_a:thumbsup:removed",
                    reactions::encode_reaction(&reaction("msg_a")),
                )],
                None,
            ),
        )
        .await
        .unwrap();
    assert!(list(&engine).is_empty(), "live read after removal");

    drop(engine);
    let reopened = WabiDbEngine::open(config(dir.path())).await.unwrap();
    assert!(list(&reopened).is_empty(), "after a restart");
}
