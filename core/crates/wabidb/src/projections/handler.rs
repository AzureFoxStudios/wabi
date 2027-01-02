//! What a projection is, and which one takes which events.

use crate::store::ProjectionState;
use crate::error::Result;
use std::collections::HashMap;
use std::sync::Arc;

/// One event of a change, on its way into the tables.
pub struct DurableEvent {
    /// The number of the change it belongs to.
    pub commit_seq: u64,
    /// What it is about, such as `ch_01H…`.
    pub stream_id: String,
    /// Such as `message_created`.
    pub event_type: String,
    pub payload: Vec<u8>,
}

/// Turns events of some types into rows.
///
/// It runs on the thread that writes, inside the transaction of the change. An
/// error takes back the whole change, so a projection that finds something
/// wrong says so instead of storing half of it.
pub trait Projection: Send + Sync {
    /// The type of the events it takes. No two projections take the same one.
    fn event_type(&self) -> &str;

    /// All types it takes, when it is more than one.
    fn event_types(&self) -> Vec<&str> {
        vec![self.event_type()]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()>;
}

/// Finds the projection for a type of event.
pub struct DispatchTable {
    handlers: HashMap<String, Arc<dyn Projection>>,
}

impl std::fmt::Debug for DispatchTable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DispatchTable").field("event_types", &self.handlers.keys()).finish()
    }
}

impl DispatchTable {
    /// Fails when two projections want the same type.
    pub fn new(handlers: Vec<Arc<dyn Projection>>) -> Result<Self> {
        let mut map = HashMap::new();
        for handler in handlers {
            for event_type in handler.event_types() {
                if map.insert(event_type.to_owned(), Arc::clone(&handler)).is_some() {
                    return Err(crate::error::WabiError::InternalInvariantViolated {
                        invariant: format!("duplicate projection handler for {event_type}"),
                    });
                }
            }
        }
        Ok(Self { handlers: map })
    }

    pub fn get(&self, event_type: &str) -> Option<&Arc<dyn Projection>> {
        self.handlers.get(event_type)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// A test handler that records every event it sees.
    struct Recorder {
        event_type: String,
        seen: Arc<AtomicU64>,
    }

    impl Projection for Recorder {
        fn event_type(&self) -> &str {
            &self.event_type
        }
        fn apply(&self, event: &DurableEvent, _state: &ProjectionState) -> Result<()> {
            assert_eq!(event.event_type, self.event_type);
            self.seen.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn make_event(event_type: &str, commit_seq: u64) -> DurableEvent {
        DurableEvent {
            commit_seq,
            stream_id: "ch_01H".into(),
            event_type: event_type.into(),
            payload: vec![],
        }
    }

    #[test]
    fn dispatch_routes_by_event_type() {
        let state = ProjectionState::new();
        let seen_a = Arc::new(AtomicU64::new(0));
        let seen_b = Arc::new(AtomicU64::new(0));
        let a: Arc<dyn Projection> = Arc::new(Recorder {
            event_type: "a".into(),
            seen: Arc::clone(&seen_a),
        });
        let b: Arc<dyn Projection> = Arc::new(Recorder {
            event_type: "b".into(),
            seen: Arc::clone(&seen_b),
        });
        let table = DispatchTable::new(vec![Arc::clone(&a), Arc::clone(&b)]).unwrap();

        // Dispatch an "a" event.
        let h = table.get("a").unwrap();
        h.apply(&make_event("a", 1), &state).unwrap();
        // Dispatch a "b" event.
        let h = table.get("b").unwrap();
        h.apply(&make_event("b", 2), &state).unwrap();

        assert_eq!(seen_a.load(Ordering::SeqCst), 1);
        assert_eq!(seen_b.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn duplicate_event_type_rejected_at_construction() {
        let a: Arc<dyn Projection> = Arc::new(Recorder {
            event_type: "dup".into(),
            seen: Arc::new(AtomicU64::new(0)),
        });
        let b: Arc<dyn Projection> = Arc::new(Recorder {
            event_type: "dup".into(),
            seen: Arc::new(AtomicU64::new(0)),
        });
        let err = DispatchTable::new(vec![a, b]).unwrap_err();
        assert!(
            matches!(err, crate::error::WabiError::InternalInvariantViolated { .. }),
            "got {err:?}"
        );
    }
}
