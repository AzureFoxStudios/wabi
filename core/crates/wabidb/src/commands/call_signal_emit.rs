//! `call_signal_emit`: Emits a signaling message within a call session.

use crate::domain::CallSignal;
use crate::error::{Result, WabiError};
use crate::command::{CommandCommit, CommandOutcome, EventToWrite, RoomOwnerPrecondition};

pub async fn emit_call_signal(
    session_id: String,
    from_user_id: u64,
    signal_type: String,
    target_user_id: Option<u64>,
    payload: String,
    signal_id: u64,
    room_owner_precondition: RoomOwnerPrecondition,
    engine: &crate::engine::WabiDbEngine,
) -> Result<CommandOutcome> {
    if session_id.is_empty() {
        return Err(WabiError::Validation {
            command: "call_signal_emit".into(),
            reason: "session_id must not be empty".into(),
        });
    }
    if signal_type.is_empty() {
        return Err(WabiError::Validation {
            command: "call_signal_emit".into(),
            reason: "signal_type must not be empty".into(),
        });
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0);

    let signal = CallSignal {
        signal_id,
        session_id: session_id.clone(),
        from_user_id,
        signal_type,
        target_user_id,
        payload,
        created_at_micros: now,
    };

    let event_payload = serde_json::to_vec(&signal).map_err(|e| WabiError::Validation {
        command: "call_signal_emit".into(),
        reason: format!("serialize failed: {e}"),
    })?;

    let cmd = CommandCommit {
        room_owner_precondition: Some(room_owner_precondition),
        caller_user_id: from_user_id,
        command_name: "call_signal_emit".into(),
        idempotency_key: None,
        events: vec![EventToWrite {
            stream_id: format!("call_signal:{}", session_id),
            event_type: "call_signal_emitted".into(),
            payload: event_payload,
        }],
        essential: false,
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
        let result = emit_call_signal(
            "".into(),
            1,
            "offer".into(),
            None,
            "{}".into(),
            1,
            room_precondition(),
            &engine,
        )
        .await;
        assert!(matches!(result, Err(WabiError::Validation { .. })));
    }

    #[tokio::test]
    async fn empty_signal_type_rejected() {
        let (_dir, engine) = setup_engine().await;
        let result = emit_call_signal(
            "s_1".into(),
            1,
            "".into(),
            None,
            "{}".into(),
            1,
            room_precondition(),
            &engine,
        )
        .await;
        assert!(matches!(result, Err(WabiError::Validation { .. })));
    }

    #[tokio::test]
    async fn happy_path_emits_signal() {
        let (_dir, engine) = setup_engine().await;
        let result = emit_call_signal(
            "s_1".into(),
            1,
            "offer".into(),
            None,
            "{}".into(),
            1,
            room_precondition(),
            &engine,
        )
        .await;
        assert!(result.is_ok());
    }
}
