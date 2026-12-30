//! A message by its id alone. Very old rooms can share an id. Then it says too
//! little, and a request that has nothing else is refused: no room is chosen for it.

use crate::error::{Result, WabiError};
use crate::projections::messages::MessageRecord;
use crate::store::{messages as rows, ProjectionState};

/// Where a refused request went wrong.
pub const INDEX: &str = "message_by_id_v1";

/// The message with this id, also a deleted one.
pub fn get(state: &ProjectionState, message_id: &str) -> Result<Option<MessageRecord>> {
    let mut found = state.read(|sql| rows::find(sql, message_id))?;
    if found.len() > 1 {
        return Err(WabiError::Corrupt {
            location: INDEX.into(),
            detail: format!("message ID {message_id} belongs to multiple rooms"),
        });
    }
    found.pop().map(|(room, found)| MessageRecord::of(room, found)).transpose()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::command::EventToWrite;
    use crate::projections::handler::{DurableEvent, Projection};
    use crate::projections::messages::{self, MessagesProjection};

    pub(crate) fn record(room: &str, id: &str) -> MessageRecord {
        MessageRecord {
            message_id: id.into(),
            channel_id: room.into(),
            author_user_id: 1,
            created_at_micros: 1,
            encrypted_body_ref: "body".into(),
            ..Default::default()
        }
    }

    /// What a change does to the tables.
    pub(crate) fn apply(state: &ProjectionState, seq: u64, event: EventToWrite) -> Result<()> {
        let EventToWrite { stream_id, event_type, payload } = event;
        MessagesProjection.apply(&DurableEvent { commit_seq: seq, stream_id, event_type, payload }, state)
    }

    /// Store a message past every check, as very old rooms have them.
    pub(crate) fn put(state: &ProjectionState, message: MessageRecord) {
        let room = message.channel_id.clone();
        state.write(|sql| rows::add(sql, &room, &message.to_store(None))).unwrap();
    }

    #[test]
    fn lookup_tracks_edits_and_deletion() {
        let state = ProjectionState::new();
        let mut row = record("ch_a", "msg_a");
        apply(&state, 1, messages::created(&row)).unwrap();
        assert_eq!(get(&state, "msg_a").unwrap(), Some(row.clone()));
        apply(&state, 2, messages::edited("ch_a", "msg_a", "edited", 2)).unwrap();
        row.encrypted_body_ref = "edited".into();
        row.edited_at_micros = Some(2);
        assert_eq!(get(&state, "msg_a").unwrap(), Some(row.clone()));
        apply(&state, 3, messages::deleted("ch_a", &["msg_a".into()], 3, 1)).unwrap();
        let left = MessageRecord {
            is_deleted: true,
            edited_at_micros: Some(3),
            encrypted_body_ref: String::new(),
            ..row
        };
        assert_eq!(get(&state, "msg_a").unwrap(), Some(left), "a deleted message keeps no content");
        assert_eq!(get(&state, "absent").unwrap(), None);
    }

    #[test]
    fn legacy_duplicate_ids_preserve_both_rooms_but_fail_id_only_resolution() {
        let state = ProjectionState::new();
        let (a, b) = (record("ch_a", "shared"), record("ch_b", "shared"));
        put(&state, a.clone());
        put(&state, b.clone());
        assert!(get(&state, "shared").is_err());
        let of = |room| MessagesProjection::get_message(&state, room, "shared").unwrap();
        assert_eq!((of("ch_a"), of("ch_b")), (Some(a), Some(b.clone())));
        // The line of the deleted one stays, so the id still says too little.
        apply(&state, 3, messages::deleted("ch_a", &["shared".into()], 3, 1)).unwrap();
        assert!(get(&state, "shared").is_err());
        assert!(of("ch_a").unwrap().is_deleted);
        assert_eq!(of("ch_b"), Some(b));
    }
}
