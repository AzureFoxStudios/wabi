//! What can go wrong in the engine.

use std::fmt;
use std::io;

/// The one error type of the engine.
#[derive(Debug)]
pub enum WabiError {
    /// A file outside the database could not be read or written.
    Io(io::Error),
    /// Something that is stored does not look as it must.
    Corrupt {
        /// Which file, table or row.
        location: String,
        detail: String,
    },
    NotFound {
        what: String,
    },
    /// SQLite could not read or write the database.
    Database {
        fault: DatabaseFault,
        /// What SQLite reported.
        detail: String,
    },
    /// The root key is not the key of this data.
    WrongRootKey {
        /// For the operator: what that means and what to do. Never the key.
        explanation: String,
    },
    /// The root key should come from the system's keychain, and there is none.
    KeychainUnavailable,
    /// More changes are waiting than the engine takes. Only commands that say
    /// they can wait get this.
    EngineBusy {
        retry_after_ms: u64,
    },
    /// This copy of the data must not be written any more.
    WriterFenced,
    /// The change breaks a rule; nothing of it was saved.
    Validation {
        command: String,
        reason: String,
    },
    /// The same command came before and was saved then.
    IdempotentReplay {
        /// The number the change got.
        commit_seq: u64,
    },
    /// Another process has the data folder open.
    AlreadyRunning,
    /// The engine itself is wrong, or was used wrongly.
    InternalInvariantViolated {
        invariant: String,
    },
}

/// What kind of trouble SQLite is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatabaseFault {
    /// The file itself is damaged.
    Damaged,
    /// The disk is full. Nothing was saved, and it works again when there is
    /// room.
    Full,
    /// The disk or the system said no.
    Other,
}

impl fmt::Display for WabiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "I/O error: {error}"),
            Self::Corrupt { location, detail } => write!(f, "corrupt {location}: {detail}"),
            Self::NotFound { what } => write!(f, "not found: {what}"),
            Self::Database { detail, .. } => write!(f, "database: {detail}"),
            Self::WrongRootKey { explanation } => write!(f, "{explanation}"),
            Self::KeychainUnavailable => write!(f, "OS keychain integration unavailable"),
            Self::EngineBusy { retry_after_ms } => write!(f, "engine busy, retry after {retry_after_ms}ms"),
            Self::WriterFenced => write!(f, "canonical writer is fenced"),
            Self::Validation { command, reason } => write!(f, "validation failed for {command}: {reason}"),
            Self::IdempotentReplay { commit_seq } => {
                write!(f, "idempotent replay; original commit_seq {commit_seq}")
            }
            Self::AlreadyRunning => write!(f, "engine already running"),
            Self::InternalInvariantViolated { invariant } => {
                write!(f, "INTERNAL INVARIANT VIOLATED: {invariant}")
            }
        }
    }
}

impl std::error::Error for WabiError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for WabiError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<tokio::task::JoinError> for WabiError {
    fn from(error: tokio::task::JoinError) -> Self {
        Self::InternalInvariantViolated { invariant: format!("a task of the engine ended: {error}") }
    }
}

pub type Result<T> = std::result::Result<T, WabiError>;
