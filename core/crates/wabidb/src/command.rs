//! A change, the way the server hands it to the engine.

/// One thing that happened. The projection that takes events of this type
/// turns it into rows (`projections`); the event itself is not kept.
#[derive(Debug, Clone)]
pub struct EventToWrite {
    /// What it is about, such as `ch_01J…` or `dm_01J…`.
    pub stream_id: String,
    /// Such as `message_created`.
    pub event_type: String,
    pub payload: Vec<u8>,
}

/// The room placement a caller saw when it allowed a write to a room. The
/// writer looks again, in the same step as the write. `None` for the epoch: a
/// room from before there were placements.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomOwnerPrecondition {
    pub channel_id: String,
    pub owner_node_id: String,
    pub expected_epoch: Option<u64>,
}

/// Something that somebody does: all of its events are saved, or none.
#[derive(Debug, Clone)]
pub struct CommandCommit {
    /// The account that does it; 0 is the server itself.
    pub caller_user_id: u64,
    /// Such as `send_message`. For error messages.
    pub command_name: String,
    /// The same key from the same account within a day is the same command: it
    /// is not saved again, and the answer is `WabiError::IdempotentReplay`.
    pub idempotency_key: Option<String>,
    /// For a write to a room. `None` is only for what belongs to no room.
    pub room_owner_precondition: Option<RoomOwnerPrecondition>,
    pub events: Vec<EventToWrite>,
    /// `false`: when a thousand changes are waiting already, refuse with
    /// `WabiError::EngineBusy` instead of waiting behind them.
    pub essential: bool,
}

/// What a saved command got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandOutcome {
    /// Its number. Every command gets the next one, and no number twice.
    pub commit_seq: u64,
    /// The server's clock, in microseconds since 1970.
    pub timestamp_micros: i64,
}
