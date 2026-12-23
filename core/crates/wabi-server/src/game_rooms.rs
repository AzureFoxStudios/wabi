//! The shared games of one server, by room. The rules and the live events are in
//! `socketio/game_ops.rs`, which is compiled into two modules; this is not.
use std::{collections::HashMap, sync::Mutex};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GameStatus { Waiting, Active, Finished }

#[derive(Clone, Debug)]
pub struct GoMove { pub x: u8, pub y: u8, pub pass: bool }

#[derive(Clone, Debug)]
pub struct GameSession {
    pub channel_id: String,
    pub game_id: String,
    pub size: u8,
    pub board: Vec<i8>,
    pub ko: Option<usize>,
    pub to_play: usize,
    pub seats: [Option<i64>; 2],
    pub seat_names: [Option<String>; 2],
    pub moves: Vec<GoMove>,
    pub consecutive_passes: u8,
    pub status: GameStatus,
    pub winner: Option<usize>,
    pub reason: String,
    /// Final counted score in points when the game ended by scoring
    /// (two passes). `None` for resignations / unfinished games.
    pub score: Option<GoScore>,
    pub revision: u64,
    pub created_at: u64,
}

/// Display-ready area score with komi already applied to white.
#[derive(Clone, Copy, Debug)]
pub struct GoScore {
    pub black: f64,
    pub white: f64,
}

#[derive(Clone, Debug)]
pub struct Room {
    pub session: Option<GameSession>,
}

/// Held by `AppState`, not by the process: tests run several servers in one
/// process, and an ordinary room id is the same in each.
pub type GameRooms = Mutex<HashMap<String, Room>>;
