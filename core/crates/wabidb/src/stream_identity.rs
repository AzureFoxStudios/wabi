//! Canonical stream identity helpers.
//!
//! The log of versions before 30 December 2026 had a folder per stream and wrote
//! the first 16 bytes of BLAKE3(stream_id) beside each record. The import reads it.

/// Maximum UTF-8 byte length: the name of a stream was the name of a folder.
pub const MAX_STREAM_ID_BYTES: usize = 255;

/// Whether an ID can be the name of a stream.
///
/// The rule comes from the older log, where each stream had a folder of that name;
/// an older version that gets the data back makes such folders again. Unicode is
/// allowed, emoji too (streams of removed reactions). Never normalize or truncate a
/// name.
pub fn is_safe_stream_id(stream_id: &str) -> bool {
    !stream_id.is_empty()
        && stream_id.len() <= MAX_STREAM_ID_BYTES
        && !matches!(stream_id, "." | "..")
        && !stream_id.chars().any(|character| {
            matches!(character, '/' | '\\' | '\0') || character.is_control()
        })
}

/// First 16 bytes of BLAKE3(stream_id), matching `StreamRef::stream_id_hash`.
pub fn stream_id_hash(stream_id: &str) -> [u8; 16] {
    let hash = blake3::hash(stream_id.as_bytes());
    let mut out = [0u8; 16];
    out.copy_from_slice(&hash.as_bytes()[..16]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_ids_are_bounded_single_components_without_losing_unicode_identity() {
        for id in ["channel:general", "reactions:msg_1:👍🏽:removed", "legacy.room-1"] {
            assert!(is_safe_stream_id(id), "valid stream identity rejected: {id}");
        }
        assert!(is_safe_stream_id(&"a".repeat(MAX_STREAM_ID_BYTES)));
        assert!(!is_safe_stream_id(&"a".repeat(MAX_STREAM_ID_BYTES + 1)));
        assert!(!is_safe_stream_id(&"👍".repeat(64)), "bound is bytes, not characters");
        for id in ["", ".", "..", "../outside", "/absolute", "nested/stream", "nested\\stream", "bad\0id", "bad\nid", "bad\u{7f}id"] {
            assert!(!is_safe_stream_id(id), "unsafe stream identity accepted: {id:?}");
        }
    }

    #[test]
    fn stream_id_hash_is_stable_and_sensitive_to_identity() {
        assert_ne!(stream_id_hash("channel:general"), stream_id_hash("channel:random"));
    }
}
