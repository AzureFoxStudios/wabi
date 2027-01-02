//! `call_session_join`: Joins a user to an existing call session.

use crate::domain::CallParticipant;
use crate::error::{Result, WabiError};
use crate::command::{CommandCommit, CommandOutcome, EventToWrite, RoomOwnerPrecondition};

pub async fn join_call_session(
    session_id: String,
    user_id: u64,
    stable_user_id: String,
    is_host: bool,
    room_owner_precondition: RoomOwnerPrecondition,
    engine: &crate::engine::WabiDbEngine,
) -> Result<CommandOutcome> {
    if session_id.is_empty() {
        return Err(WabiError::Validation {
            command: "call_session_join".into(),
            reason: "session_id must not be empty".into(),
        });
    }

    let participant = CallParticipant::new(session_id.clone(), user_id, stable_user_id, is_host);

    let payload = serde_json::to_vec(&participant).map_err(|e| WabiError::Validation {
        command: "call_session_join".into(),
        reason: format!("serialize failed: {e}"),
    })?;

    let cmd = CommandCommit {
        room_owner_precondition: Some(room_owner_precondition),
        caller_user_id: user_id,
        command_name: "call_session_join".into(),
        idempotency_key: None,
        events: vec![EventToWrite {
            stream_id: format!("call_participant:{}", participant.participant_key),
            event_type: "call_participant_joined".into(),
            payload,
        }],
        essential: true,
    };

    engine.run_command(cmd).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::WabiDbEngine;
    use tempfile::tempdir;

    async fn setup_engine() -> (tempfile::TempDir, WabiDbEngine) {
        let dir = tempdir().unwrap();
        let engine = crate::tests::open(dir.path()).await;
        crate::commands::call_session_create::create_call_session(
            "s_1".into(),
            "ch_1".into(),
            "audio-call".into(),
            1,
            10,
            "webrtc".into(),
            room_precondition(),
            &engine,
        )
        .await
        .unwrap();
        (dir, engine)
    }

    fn room_precondition() -> RoomOwnerPrecondition {
        RoomOwnerPrecondition {
            channel_id: "ch_1".into(),
            owner_node_id: "node-1".into(),
            expected_epoch: None,
        }
    }

    #[tokio::test]
    async fn empty_session_id_rejected() {
        let (_dir, engine) = setup_engine().await;
        let result = join_call_session(
            "".into(),
            1,
            "stable-1".into(),
            false,
            room_precondition(),
            &engine,
        )
        .await;
        assert!(matches!(result, Err(WabiError::Validation { .. })));
    }

    #[tokio::test]
    async fn happy_path_joins_session() {
        let (_dir, engine) = setup_engine().await;
        let result = join_call_session(
            "s_1".into(),
            1,
            "stable-1".into(),
            false,
            room_precondition(),
            &engine,
        )
        .await;
        assert!(result.is_ok());
    }
}
