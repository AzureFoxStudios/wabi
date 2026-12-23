//! One way to compare a secret somebody sent with the one we know.
use sha2::{Digest, Sha256};

/// Below this a secret an operator chose can be guessed; the replica and inbox
/// binaries refuse to start with less.
pub const SHORT_SECRET: usize = 32;

/// Compares fixed-length digests, so neither the content nor the length of the
/// secret shows in the timing. An empty expected secret matches nothing.
pub fn same_secret(expected: &str, provided: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let expected = Sha256::digest(expected.as_bytes());
    let provided = Sha256::digest(provided.as_bytes());
    expected.iter().zip(provided.iter()).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

/// Says in the log that a secret is weak. It still works: refusing it would
/// switch off what the operator already runs.
pub fn warn_if_short(name: &str, secret: &str) {
    if !secret.is_empty() && secret.len() < SHORT_SECRET {
        tracing::warn!("{name} has fewer than {SHORT_SECRET} characters and can be guessed; use a longer random value");
    }
}

#[cfg(test)]
mod tests {
    use super::same_secret;

    #[test]
    fn only_the_whole_secret_matches_and_an_empty_one_never_does() {
        assert!(same_secret("a-long-secret", "a-long-secret"));
        for wrong in ["", "a", "a-long-secre", "a-long-secret ", "a-long-secreT", "a-long-secret-and-more"] {
            assert!(!same_secret("a-long-secret", wrong), "{wrong:?}");
        }
        assert!(!same_secret("", ""));
    }
}
