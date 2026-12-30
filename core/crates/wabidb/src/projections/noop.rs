//! Events that change no table. They are accepted, and nothing reads them.

use crate::error::Result;
use crate::projections::handler::{DurableEvent, Projection};

pub struct NoopProjection;

impl Projection for NoopProjection {
    fn event_type(&self) -> &str {
        "member_joined"
    }

    fn event_types(&self) -> Vec<&str> {
        vec![
            "member_joined",
            "member_left",
            "channel_renamed",
        ]
    }

    fn apply(
        &self,
        _event: &DurableEvent,
        _state: &crate::store::ProjectionState,
    ) -> Result<()> {
        Ok(())
    }
}
