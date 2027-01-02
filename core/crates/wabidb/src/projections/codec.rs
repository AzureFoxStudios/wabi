use crate::error::Result;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};

/// Trait for durable projection record types that can be encoded/decoded.
///
/// `encode` and `decode` have no default bodies on purpose. They once
/// defaulted to raw postcard, so an implementor that did not override them
/// wrote unversioned bytes through any `T: RecordCodec` path (for example
/// `payments::encode_record`). Every implementor now states its own durable
/// layout, normally by delegating to `format::versioned` (see that module for
/// how to change a record's fields). `record_codec_never_writes_unversioned_bytes`
/// in `tests/golden_records.rs` checks each implementor.
pub trait RecordCodec: Sized + Serialize + DeserializeOwned {
    /// Human-readable name for error messages (default: "RecordCodec").
    fn codec_name() -> &'static str {
        "RecordCodec"
    }

    /// Encode this record to bytes for storage, with the versioned header.
    fn encode(&self) -> Vec<u8>;

    /// Decode a record from bytes: versioned, or the legacy raw postcard that
    /// builds before versioning wrote.
    fn decode(buf: &[u8]) -> Result<Self>;
}

/// For a list that people look at: a row whose record cannot be read is left
/// out, so that it does not take the others with it, and the log names it once.
///
/// Never for a table that says who may do what, and never for a row that is
/// about to be changed. There it is an error: something that nobody can read is
/// not something that is not there.
pub(crate) fn readable<T>(table: &str, key: &[u8], record: Result<T>) -> Option<T> {
    record.inspect_err(|error| {
        if is_news(table, key) {
            tracing::error!(table, key = %key.escape_ascii(), %error, "a row cannot be read; the lists leave it out");
        }
    }).ok()
}

/// Whether the log does not name this row yet. After a thousand rows it has
/// said enough.
pub(super) fn is_news(table: &str, key: &[u8]) -> bool {
    static NAMED: Mutex<Option<HashSet<(Box<str>, Box<[u8]>)>>> = Mutex::new(None);
    let mut named = NAMED.lock().unwrap_or_else(PoisonError::into_inner);
    let named = named.get_or_insert_default();
    named.len() < 1_000 && named.insert((table.into(), key.into()))
}
