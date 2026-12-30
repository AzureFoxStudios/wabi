//! `call_session_end`: Marks a call session as ended.

use crate::error::{Result, WabiError};
use crate::command::{CommandCommit, CommandOutcome, EventToWrite, RoomOwnerPrecondition};

pub async fn end_call_session(
    session_id: String,
    actor_user_id: u64,
    room_owner_precondition: RoomOwnerPrecondition,
    engine: &crate::engine::WabiDbEngine,
) -> Result<CommandOutcome> {
    if session_id.is_empty() {
        return Err(WabiError::Validation {
            command: "call_session_end".into(),
            reason: "session_id must not be empty".into(),
        });
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0);

    let event_payload = serde_json::json!({
        "session_id": session_id,
        "ended_at_micros": now,
        "active": false,
        "last_updated_at_micros": now,
    });

    let payload = serde_json::to_vec(&event_payload).map_err(|e| WabiError::Validation {
        command: "call_session_end".into(),
        reason: format!("serialize failed: {e}"),
    })?;

    let cmd = CommandCommit {
        room_owner_precondition: Some(room_owner_precondition),
        caller_user_id: actor_user_id,
        command_name: "call_session_end".into(),
        idempotency_key: None,
        events: vec![EventToWrite {
            stream_id: format!("call_session:{}", session_id),
            event_type: "call_session_ended".into(),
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
        let result = end_call_session("".into(), 1, room_precondition(), &engine).await;
        assert!(matches!(result, Err(WabiError::Validation { .. })));
    }

    #[tokio::test]
    async fn happy_path_ends_session() {
        let (_dir, engine) = setup_engine().await;
        let result =
            end_call_session("s_1".into(), 1, room_precondition(), &engine).await;
        assert!(result.is_ok());
    }
}
