//! Short names for "the same key" and "the same commits", for backups.
use crate::commit_index::record::CommitIndexEntry;

/// Names the root key of a database without revealing it, so that a backup can
/// say which key it belongs to. Not a login of any kind.
pub fn replica_fingerprint(root_key: &[u8; 32]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"wabi-replica-root-v1");
    hasher.update(root_key);
    hex::encode(hasher.finalize().as_bytes())
}

/// Fingerprint the canonical commit-index prefix: two copies with the same one
/// hold the same commits up to that point. It is not a proof of complete
/// file/sidecar state or the contents of referenced segment files.
pub fn commit_prefix_fingerprint(entries: &[CommitIndexEntry], through_seq: u64) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"wabi-commit-prefix-v1\0");
    for entry in entries
        .iter()
        .take_while(|entry| entry.commit_seq <= through_seq)
    {
        hasher.update(&entry.encode());
    }
    hex::encode(hasher.finalize().as_bytes())
}
