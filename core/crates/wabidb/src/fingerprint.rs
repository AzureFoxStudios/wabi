//! A short name for a root key, for backups.

/// Names the root key of a database without revealing it, so that a database
/// and its backups can say which key they belong to. Not a login of any kind.
/// (The words in the hash are from the time when servers could copy each other;
/// every backup has names that were made with them.)
pub fn root_key_name(root_key: &[u8; 32]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"wabi-replica-root-v1");
    hasher.update(root_key);
    hasher.finalize().to_hex().to_string()
}
