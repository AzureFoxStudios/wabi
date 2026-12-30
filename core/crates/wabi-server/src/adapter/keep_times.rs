//! How long the rooms keep their messages (`wabidb::projections::keep_times`).

use super::{now_micros, WdbAdapter};
use std::collections::BTreeMap;
use wabidb::error::Result;
use wabidb::projections::keep_times::{self, RoomTimes};

impl WdbAdapter {
    /// How long a room keeps its messages, and did before.
    pub fn keep_times(&self, room: &str) -> Result<RoomTimes> {
        keep_times::of(self.engine.projection_state(), room)
    }

    /// Whether nothing is stored of what is written in a room now.
    pub fn room_is_live(&self, room: &str) -> Result<bool> {
        Ok(self.keep_times(room)?.label() == "live")
    }

    /// Not before what an older version kept beside the database is in it. For whoever
    /// gives a new room its time: asked before the room is made.
    pub fn can_set_keep_times(&self) -> Result<()> {
        if keep_times::are_here(self.engine.projection_state())? {
            return Ok(());
        }
        Err(keep_times::not_here_yet())
    }

    /// Give a room a time from now on, and the same to those of `breakouts` that
    /// still take on its time.
    pub async fn set_keep_time(&self, room: &str, label: &str, breakouts: &[String], actor: u64) -> Result<()> {
        let now = now_micros();
        let breakouts = breakouts.iter().map(|breakout| keep_times::as_above(breakout, room, now));
        let events = [keep_times::set(room, label, now)].into_iter().chain(breakouts).collect();
        self.commit_events(actor, "set_keep_time", events, None).await.map(drop)
    }

    /// New breakout rooms take on the time of their voice room, and go on doing so.
    pub async fn follow_keep_time(&self, breakouts: &[String], voice_room: &str, actor: u64) -> Result<()> {
        if breakouts.is_empty() {
            return Ok(());
        }
        let now = now_micros();
        let events = breakouts.iter().map(|breakout| keep_times::follow(breakout, voice_room, now)).collect();
        self.commit_events(actor, "follow_keep_time", events, None).await.map(drop)
    }

    /// Bring what an older version kept beside the database into it.
    pub(crate) async fn take_over_keep_times(&self, rooms: BTreeMap<String, RoomTimes>) -> Result<()> {
        let event = keep_times::take_over(rooms, now_micros());
        self.commit_events(0, "take_over_keep_times", vec![event], None).await.map(drop)
    }
}
