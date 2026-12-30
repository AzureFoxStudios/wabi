//! What a change has to pass before it is applied, and how it is applied.
//!
//! Both run on the writer's side of the tables, in the same transaction: the
//! checks see every change before this one, and nothing can come in between.
//! When a check or a projection says no, the whole change is taken back.

use super::handler::{DispatchTable, DurableEvent};
use super::{auth_revocations, call_sessions, deleted_rooms, recovery_codes, room_placement, room_writes, users, workspace_writes};
use crate::error::{Result, WabiError};
use crate::command::{EventToWrite, RoomOwnerPrecondition};
use crate::store::ProjectionState;

/// Whether the events of one command may be applied. The order matters only
/// for which refusal somebody sees first.
pub(crate) fn check(
    command_name: &str,
    events: &[EventToWrite],
    owner: Option<&RoomOwnerPrecondition>,
    seq: u64,
    timestamp_micros: i64,
    state: &ProjectionState,
    node_id: &str,
) -> Result<()> {
    if !events.iter().all(|event| crate::stream_identity::is_safe_stream_id(&event.stream_id)) {
        return Err(WabiError::Validation {
            command: command_name.to_owned(),
            reason: "a stream id is empty, longer than 255 bytes, or has a slash or a control character".into(),
        });
    }
    deleted_rooms::preflight(events, owner, state)?;
    if let Some(owner) = owner {
        room_placement::preflight_room_owner(owner, state, node_id)?;
    }
    workspace_writes::preflight_command(events, owner, state)?;
    room_writes::preflight_command(events, owner, state)?;
    call_sessions::preflight_room_writes(events, owner, state)?;
    room_placement::preflight_command(events, seq, state)?;
    auth_revocations::preflight(events, state, timestamp_micros.max(0) as u64 / 1_000_000)?;
    users::preflight_command(events, state)?;
    recovery_codes::preflight(events, state)
}

/// Hand every event of one change to its projection.
pub(crate) fn apply(
    events: Vec<EventToWrite>,
    commit_seq: u64,
    state: &ProjectionState,
    handlers: &DispatchTable,
) -> Result<()> {
    for event in events {
        let handler = handlers.get(&event.event_type).ok_or_else(|| WabiError::InternalInvariantViolated {
            invariant: format!("no projection takes events of the type {:?}", event.event_type),
        })?;
        let event = DurableEvent {
            commit_seq,
            stream_id: event.stream_id,
            event_type: event.event_type,
            payload: event.payload,
        };
        handler.apply(&event, state)?;
    }
    Ok(())
}
