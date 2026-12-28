//! Explicit, bounded file set for experimental Authority sidecar catch-up.
//! This is not a whole-instance checkpoint or a promotion certificate.
//! `jwt_secret` (the key that signs every sign-in) is deliberately not a
//! sidecar: the copy never receives it (owner answer 43); the operator sets it
//! by hand on a switch-over. `lore_backups.json` stays behind as well: it holds
//! tokens for other sites, and two servers must not write one Git backup. Of the private-access add-on only `keys.json` is
//! carried: the public keys of the devices and which of them are blocked. Its
//! other files, and the private keys of any other program, stay behind.

use serde::{Deserialize, Serialize};

pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

pub const NAMES: &[&str] = &[
    "addons.json",
    "admin_policies.json",
    "ai_connections.json",
    "ai_spaces.json",
    "ai_spaces.json.damaged",
    "blacklist.txt",
    "blob_registry.json",
    "bot_ai_sponsors.json",
    "bot_post_policy.json",
    "bot_requests.json",
    "bots.json",
    "channel_retention.json",
    "community_roster.json",
    "community_setup.json",
    "conversation_bot_workspace.json",
    "conversation_hidden.json",
    "conversation_notes.json",
    "e2ee_state.json",
    "file_offer_policy.json",
    "forum_extras.json",
    "job_queue.json",
    "join-invites-v1.json",
    "lore_roles.json",
    "media_nodes.json",
    "media_rooms.json",
    "node_registry.json",
    "owner_handover.json",
    "recovery_codes.json",
    "revocations.json",
    "server_center.json",
    "service_endpoints.json",
    "staff-password-resets-v1.json",
    TAILCAT_KEYS,
    "upload_closings.json",
    "upload_links.json",
    "upload_registry.json",
    "voice_listen_only_speakers.json",
    "voice_policies.json",
    "volunteer_boosters.json",
    "web_push.json",
];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SidecarDigest {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SidecarInventory {
    pub files: Vec<SidecarDigest>,
}

/// The one name with a folder in it.
const TAILCAT_KEYS: &str = "tailcat/keys.json";

/// Names a receiver from before December 2026 refuses.
pub fn is_new(name: &str) -> bool {
    ["ai_spaces.json.damaged", "community_setup.json", "forum_extras.json", TAILCAT_KEYS, "upload_closings.json"].contains(&name)
}

/// `name` as one part of an address.
pub fn in_address(name: &str) -> String {
    name.replace('/', "%2F")
}

/// The folder and the plain file name of an allowed name below `dir`.
pub fn place(dir: &std::path::Path, name: &str) -> (std::path::PathBuf, String) {
    match name.split_once('/') {
        Some((folder, file)) => (dir.join(folder), file.to_owned()),
        None => (dir.to_owned(), name.to_owned()),
    }
}

pub fn allowed(name: &str) -> bool {
    NAMES.contains(&name)
}

pub fn valid_digest(entry: &SidecarDigest) -> bool {
    allowed(&entry.name)
        && entry.size <= MAX_FILE_BYTES as u64
        && entry.sha256.len() == 64
        && entry.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_names_are_unique_and_pathless() {
        let mut names = std::collections::HashSet::new();
        for name in NAMES {
            assert!(names.insert(name));
            assert!(!name.contains('/') || *name == TAILCAT_KEYS);
            assert!(!name.contains('\\') && !name.contains("..") && !name.starts_with('/'));
        }
        assert!(!allowed("wabidb/root_key"));
        assert!(!allowed("../jwt_secret"));
    }

    #[test]
    fn ai_space_marks_are_carried_and_the_list_stays_sorted() {
        assert!(allowed("ai_spaces.json"));
        // Each holds a "no" that a copy must not forget: old chat of a human space
        // stays hidden from AIs, a file of a deleted message closes, a device is blocked.
        for name in ["ai_spaces.json.damaged", "upload_closings.json", TAILCAT_KEYS] {
            assert!(allowed(name), "{name}");
        }
        for name in ["tailcat/settings.json", "tailcat/addr.txt", "tailcat/../jwt_secret", "keys.json"] {
            assert!(!allowed(name), "{name}");
        }
    }

    #[test]
    fn signing_key_is_never_a_sidecar() {
        // Owner answer 43: the experimental copy never receives the key that
        // signs every sign-in; the operator sets it by hand on a switch-over.
        assert!(!allowed("jwt_secret"));
        assert!(!NAMES.contains(&"jwt_secret"));
        assert!(allowed("revocations.json"));
        assert!(allowed("conversation_notes.json"));
    }

    #[test]
    fn inventory_digest_must_name_a_bounded_allowlisted_file() {
        let valid = SidecarDigest {
            name: "conversation_notes.json".into(),
            size: 1,
            sha256: hex::encode([0u8; 32]),
        };
        assert!(valid_digest(&valid));
        assert!(!valid_digest(&SidecarDigest {
            name: "../jwt_secret".into(),
            ..valid.clone()
        }));
        assert!(!valid_digest(&SidecarDigest {
            size: MAX_FILE_BYTES as u64 + 1,
            ..valid.clone()
        }));
        assert!(!valid_digest(&SidecarDigest {
            sha256: "not-a-sha256".into(),
            ..valid
        }));
    }
}
