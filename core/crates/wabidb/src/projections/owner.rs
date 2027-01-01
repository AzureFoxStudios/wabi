use crate::store::ProjectionState;
use crate::error::Result;
use crate::projections::handler::{DurableEvent, Projection};
use serde::{Deserialize, Serialize};

/// Singleton record recording which user owns the server.
/// Stored under the `server_meta` index with a fixed key, so it never
/// collides with the `users` projection and does not require changing the
/// `UserRecord` postcard schema (which would corrupt existing data).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OwnerRecord {
    pub owner_user_id: u64,
}

pub const OWNER_KEY: &[u8] = b"owner";

/// What an `owner_claimed` event says.
pub(crate) fn decode(payload: &[u8]) -> Result<OwnerRecord> {
    serde_json::from_slice(payload).map_err(|e| crate::error::WabiError::Corrupt {
        location: "owner projection".into(),
        detail: format!("owner decode failed: {e}"),
    })
}

pub struct OwnerProjection;

impl Projection for OwnerProjection {
    fn event_type(&self) -> &str {
        "owner_claimed"
    }

    fn event_types(&self) -> Vec<&str> {
        vec!["owner_claimed"]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let rec = decode(&event.payload)?;
        let value = serde_json::to_vec(&rec).map_err(|e| crate::error::WabiError::Corrupt {
            location: "owner projection".into(),
            detail: format!("owner encode failed: {e}"),
        })?;
        state.insert("server_meta", OWNER_KEY.to_vec(), value)?;
        Ok(())
    }
}

impl OwnerProjection {
    /// The account that owns the server. `None`: nobody claimed it yet. A row that
    /// cannot be read is an error, or the next person could claim the server.
    pub fn get_owner(state: &ProjectionState) -> Result<Option<u64>> {
        let Some(value) = state.get("server_meta", OWNER_KEY)? else { return Ok(None) };
        serde_json::from_slice::<OwnerRecord>(&value).map(|record| Some(record.owner_user_id)).map_err(|error| {
            crate::error::WabiError::Corrupt { location: "server_meta".into(), detail: format!("the owner: {error}") }
        })
    }
}
