//! Give a room to a node, as a placement event would. With another node's id
//! every chat write to the room fails here when it is stored.
use wabi_server::adapter::WdbAdapter;
use wabidb::{
    format::record::RecordKind,
    projections::room_placement::{decode, stream_id, RoomPlacementRecord, EVENT, INDEX},
    sequencer::types::{CommandCommit, EventToWrite},
};

pub async fn place(store: &WdbAdapter, channel_id: &str, owner_node_id: &str) {
    let epoch = store
        .engine()
        .projection_state()
        .get(INDEX, channel_id.as_bytes())
        .map(|bytes| decode(&bytes).unwrap().epoch + 1)
        .unwrap_or(1);
    let stream = stream_id(channel_id);
    store
        .engine()
        .get_or_create_stream_key(&stream)
        .await
        .unwrap();
    let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
    store
        .engine()
        .run_command(CommandCommit {
            room_owner_precondition: None,
            caller_user_id: 0,
            caller_device_id: "placement-admission-test".into(),
            command_name: "test_placement".into(),
            idempotency_key: None,
            events: vec![EventToWrite {
                stream_id: stream,
                event_type: EVENT.into(),
                stream_kind: 6,
                record_kind: RecordKind::Event,
                plaintext: serde_json::to_vec(&RoomPlacementRecord {
                    schema_version: 1,
                    channel_id: channel_id.into(),
                    epoch,
                    owner_node_id: owner_node_id.into(),
                    replica_node_ids: vec![],
                })
                .unwrap(),
            }],
            essential: true,
            response_tx,
        })
        .await
        .unwrap();
}
