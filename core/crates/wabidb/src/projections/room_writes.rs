//! Which room a message or a reaction belongs to, before it is stored. A room
//! with a placement takes no write that does not say whose room it is.

use crate::{
    store::ProjectionState,
    error::{Result, WabiError},
    projections::{message_lookup, messages, reactions, room_placement},
    command::{EventToWrite, RoomOwnerPrecondition},
};

fn invalid(reason: &str) -> WabiError {
    WabiError::Validation {
        command: "room_owner_precondition".into(),
        reason: reason.into(),
    }
}

pub(crate) fn bind(
    room: &str,
    condition: Option<&RoomOwnerPrecondition>,
    state: &ProjectionState,
) -> Result<()> {
    if room.is_empty() || room.len() > 512 || room.chars().any(char::is_control) {
        return Err(invalid("invalid write parent room"));
    }
    match condition {
        Some(condition) if condition.channel_id != room => Err(invalid(
            "write owner condition does not match the actual parent room",
        )),
        None if state.get(room_placement::INDEX, room.as_bytes())?.is_some() => {
            Err(invalid("placed room write lacks an owner condition"))
        }
        _ => Ok(()),
    }
}

pub(crate) fn preflight_command(
    events: &[EventToWrite],
    condition: Option<&RoomOwnerPrecondition>,
    state: &ProjectionState,
) -> Result<()> {
    let is_message = |event: &EventToWrite| messages::EVENTS.contains(&&*event.event_type);
    let is_reaction = |event: &EventToWrite| matches!(&*event.event_type, "reaction_added" | "reaction_removed");
    // Placement commits are control boundaries. No existing message path
    // needs to change an owner and mutate its room in one command; require
    // the later write to observe the applied placement instead.
    let is_placement =
        |event: &EventToWrite| matches!(&*event.event_type, room_placement::EVENT | room_placement::INIT_EVENT);
    if events.iter().any(is_placement) && events.iter().any(|event| is_message(event) || is_reaction(event)) {
        return Err(invalid("placement changes and message writes require separate commands"));
    }
    for event in events {
        if is_message(event) {
            // Its stream is its room; the projection looks for the message only
            // there.
            bind(&event.stream_id, condition, state)?;
        } else if is_reaction(event) {
            let reaction = reactions::decode_reaction(&event.payload)?;
            let added = event.event_type == "reaction_added";
            let expected = if added {
                format!("reactions:{}", reaction.message_id)
            } else {
                format!("reactions:{}:{}:removed", reaction.message_id, reaction.reaction_type)
            };
            if event.stream_id != expected {
                return Err(invalid("reaction write stream does not match its target"));
            }
            let message = message_lookup::get(state, &reaction.message_id)?
                .filter(|message| !(added && message.is_deleted))
                .ok_or_else(|| invalid("reaction write has no stored parent message"))?;
            bind(&message.channel_id, condition, state)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projections::message_lookup::tests::{apply, put, record};

    fn react(added: bool, message_id: &str) -> EventToWrite {
        let reaction = reactions::Reaction {
            message_id: message_id.into(),
            user_id: 1,
            reaction_type: "thumbsup".into(),
            created_at_micros: 1,
            key_id: "v0".into(),
        };
        EventToWrite {
            event_type: if added { "reaction_added" } else { "reaction_removed" }.into(),
            stream_id: format!("reactions:{message_id}{}", if added { "" } else { ":thumbsup:removed" }),
            payload: reactions::encode_reaction(&reaction),
        }
    }

    fn placed(room: &str) -> ProjectionState {
        let state = ProjectionState::new();
        let placement = room_placement::RoomPlacementRecord {
            schema_version: 1,
            channel_id: room.into(),
            epoch: 1,
            owner_node_id: "site-a".into(),
            replica_node_ids: vec![],
        };
        state.insert(room_placement::INDEX, room, serde_json::to_vec(&placement).unwrap()).unwrap();
        state
    }

    #[test]
    fn placed_message_and_reaction_events_require_the_actual_room_guard() {
        let state = placed("ch_actual");
        put(&state, record("ch_actual", "msg_a"));
        let condition = RoomOwnerPrecondition {
            channel_id: "ch_actual".into(),
            owner_node_id: "site-a".into(),
            expected_epoch: Some(1),
        };
        let wrong = RoomOwnerPrecondition { channel_id: "ch_other".into(), ..condition.clone() };
        for mut command in [
            messages::created(&record("ch_actual", "msg_new")),
            messages::edited("ch_actual", "msg_a", "edited", 2),
            messages::pinned("ch_actual", "msg_a", true),
            messages::deleted("ch_actual", &["msg_a".into()], 2, 1),
            messages::cleared("ch_actual", 3),
            react(true, "msg_a"),
            react(false, "msg_a"),
        ] {
            let kind = command.event_type.clone();
            let check = |command: &EventToWrite, condition| {
                preflight_command(std::slice::from_ref(command), condition, &state)
            };
            assert!(check(&command, Some(&condition)).is_ok(), "{kind}");
            assert!(check(&command, None).is_err(), "{kind}");
            assert!(check(&command, Some(&wrong)).is_err(), "{kind}");
            command.stream_id = "unrelated".into();
            assert!(check(&command, Some(&condition)).is_err(), "{kind}");
        }
    }

    /// The room that the guard is for is the only one in which the change happens.
    #[test]
    fn a_change_of_a_message_stays_in_the_room_it_names() {
        let state = ProjectionState::new();
        put(&state, record("ch_a", "msg_a"));
        let elsewhere = |mut event: EventToWrite| {
            event.stream_id = "ch_b".into();
            event
        };
        for event in [
            elsewhere(messages::created(&record("ch_a", "msg_new"))),
            messages::created(&record("ch_b", "msg_a")),
            messages::edited("ch_b", "msg_a", "edited", 2),
            messages::pinned("ch_b", "msg_a", true),
        ] {
            let kind = event.event_type.clone();
            assert!(apply(&state, 2, event).is_err(), "{kind}");
        }
        for event in [messages::deleted("ch_b", &["msg_a".into()], 2, 1), messages::cleared("ch_b", 2)] {
            apply(&state, 2, event).unwrap();
        }
        assert_eq!(message_lookup::get(&state, "msg_a").unwrap(), Some(record("ch_a", "msg_a")));
        assert_eq!(messages::stored_message_count(&state), 1);
    }

    #[test]
    fn a_reaction_needs_a_message_that_is_there() {
        let state = ProjectionState::new();
        let check = |event: EventToWrite| preflight_command(&[event], None, &state);
        assert!(check(react(true, "msg_a")).is_err());
        assert!(check(react(false, "msg_a")).is_err());
        put(&state, record("ch_a", "msg_a"));
        assert!(check(react(true, "msg_a")).is_ok());
        apply(&state, 2, messages::deleted("ch_a", &["msg_a".into()], 2, 1)).unwrap();
        assert!(check(react(true, "msg_a")).is_err());
        assert!(check(react(false, "msg_a")).is_ok());
    }

    #[test]
    fn placement_changes_and_message_writes_require_separate_commits() {
        let state = ProjectionState::new();
        let placement = || EventToWrite {
            event_type: room_placement::EVENT.into(),
            stream_id: "unused".into(),
            payload: vec![],
        };
        for write in [messages::created(&record("ch_a", "msg_a")), react(true, "msg_a")] {
            for events in [vec![placement(), write.clone()], vec![write, placement()]] {
                assert!(preflight_command(&events, None, &state).is_err());
            }
        }
    }
}
