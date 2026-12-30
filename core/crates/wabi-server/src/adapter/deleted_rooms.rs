//! The end of what was in a deleted room (`wabidb::projections::deleted_rooms`).

use super::WdbAdapter;
use wabidb::{error::Result, projections::deleted_rooms};

impl WdbAdapter {
    /// Erase the next part of this deleted room. False when that was the last.
    pub(crate) async fn erase_some_of_deleted_room(&self, room: &str) -> Result<bool> {
        self.commit_events(0, "erase_deleted_room", vec![deleted_rooms::erase_some(room)], None).await?;
        deleted_rooms::is_left(self.engine.projection_state(), room)
    }
}
