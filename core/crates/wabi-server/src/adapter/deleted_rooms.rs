//! The end of what was in a deleted room (`wabidb::projections::deleted_rooms`).

use super::WdbAdapter;
use crate::error::Result as ApiResult;
use serde::Deserialize;
use std::sync::atomic::Ordering;
use wabidb::{
    error::Result,
    projections::deleted_rooms::{self, PRESENTATION},
};

/// A presentation that was held in a room.
pub(crate) struct HeldIn {
    pub room: String,
    /// Its name among the documents.
    pub key: String,
    /// Its bytes, slides and pictures included.
    pub size: usize,
}

impl WdbAdapter {
    /// Erase the next part of this deleted room: these presentations or, when there are
    /// none, what is next. False when that was the last.
    pub(crate) async fn erase_some_of_deleted_room(&self, room: &str, presentations: Vec<String>) -> Result<bool> {
        self.commit_events(0, "erase_deleted_room", vec![deleted_rooms::erase_presentations(room, presentations)], None).await?;
        let left = deleted_rooms::is_left(self.engine.projection_state(), room)?;
        if !left {
            // Its meetings are also kept in memory: they are read anew.
            self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        }
        Ok(left)
    }

    /// The presentations that were held in these rooms. It reads those of everybody, and the
    /// writer does not wait for it.
    pub(crate) async fn presentations_held_in(&self, rooms: &[String]) -> ApiResult<Vec<HeldIn>> {
        #[derive(Deserialize)]
        struct Row {
            key: String,
            value: Held,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Held {
            channel_id: Option<String>,
        }
        let rooms = rooms.to_vec();
        self.workspace_walk(PRESENTATION, move |bytes| {
            // Most name none of the rooms, and those are not even parsed.
            if !std::str::from_utf8(bytes).is_ok_and(|text| rooms.iter().any(|room| text.contains(room.as_str()))) {
                return Ok(None);
            }
            // Where a damaged one was held cannot be told, and nobody can open it.
            let Ok(Row { key, value }) = serde_json::from_slice(bytes) else { return Ok(None) };
            Ok(value.channel_id.filter(|room| rooms.contains(room)).map(|room| HeldIn { room, key, size: bytes.len() }))
        })
        .await
    }
}
