//! A room whose id no other throwaway server in this test program has.
use super::server::Server;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// Boards, games and relayed sound are kept per process, and an ordinary room id
/// is the same in every throwaway server, so each room gets an id of its own.
pub async fn unique_room(s: &Server, name: &str, kind: ChannelKind) -> String {
    use wabidb::sequencer::types::{CommandCommit, EventToWrite};
    let id = format!("room-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&id, name, s.owner);
    channel.channel_kind = kind;
    let engine = s.state.wdb.engine();
    engine.get_or_create_stream_key(&id).await.unwrap();
    let event = EventToWrite {
        stream_id: id.clone(), event_type: "channel_created".into(), stream_kind: 6,
        record_kind: wabidb::format::record::RecordKind::Event, plaintext: serde_json::to_vec(&channel).unwrap(),
    };
    engine
        .run_command(CommandCommit {
            caller_user_id: s.owner, caller_device_id: "fixture".into(), command_name: "unique_room_fixture".into(),
            idempotency_key: None, room_owner_precondition: None, essential: true,
            response_tx: tokio::sync::oneshot::channel().0, events: vec![event],
        })
        .await
        .unwrap();
    assert_eq!(s.state.wdb.get_channel(&id).await.unwrap().unwrap().channel_kind, kind);
    id
}
