//! The small files beside the database, in one place: what each one holds, what
//! an operator can do when it is damaged, and whether it can be read now.
//!
//! Two readers use it. A start that a damaged file stops says all of this on
//! the screen and in the log. Admin › Rules overview names every file that
//! cannot be read (`api::server_rules`).
//!
//! Not in the list: `community_roster.json`, `revocations.json` and
//! `recovery_codes.json`. An older version wrote them; they are read once, when
//! their content moves into the database, and never again. That is true of
//! `channel_retention.json` and the files in `moved_files` as well, but their
//! first start needs them to be there.

use crate::state::AppState;
use std::path::Path;

const MANUAL: &str = "docs/deployment/BACKUP_AND_RECOVERY.md, \"A damaged small file\"";

pub struct SmallFile {
    pub name: &'static str,
    /// Completes "It holds ...".
    pub holds: &'static str,
    /// What the operator can do beside putting a backup back. Empty: nothing else.
    pub otherwise: &'static str,
    /// Asks the disk and, for what is read once at the start, memory too.
    is_damaged: fn(&AppState) -> bool,
}

const fn file(name: &'static str, holds: &'static str, otherwise: &'static str, is_damaged: fn(&AppState) -> bool) -> SmallFile {
    SmallFile { name, holds, otherwise, is_damaged }
}

/// In the order the overview names them.
pub const FILES: &[SmallFile] = &[
    file("admin_policies.json", "the settings of the server: who may join, what staff may do, the pause of all bots",
        "The owner can start it again in Admin › Rules overview.",
        |state| crate::sidecar_store::read::<serde_json::Map<String, serde_json::Value>>(&at(state, "admin_policies.json")).is_err()),
    file("server_center.json", "the community rules, which rooms are closed to whom, word filters and reports",
        "", |state| crate::api::server_center::validate_sidecar(&state.config.data_dir).is_err()),
    file("ai_spaces.json", "which rooms AI accounts may not open",
        "The owner can reset it in Admin › Channels.", |state| crate::ai_spaces::load(&state.config.data_dir).is_err()),
    file("addons.json", "which add-ons are switched on", "Switching an add-on in Settings starts a new one.",
        |state| crate::addon_switches::file_is_damaged(state)),
    file("media_rooms.json", "which call uses which helper machine", "", |state| state.media_registry.is_damaged()),
    file("media_nodes.json", "the helper machines for calls", "", |state| state.media_nodes.is_damaged()),
    file("blob_registry.json", "the list of files that programs stored through /api/blobs", "", |state| state.blob_registry.is_damaged()),
    file("upload_links.json", "how links to uploaded files open", "Saving the setting in Admin › Storage starts a new one.",
        |state| state.upload_links.file_is_damaged()),
    file("ai_connections.json", "the AI invites and the hashes of their sign-ins",
        "If there is no backup, removing it ends every AI connection; nothing else is lost.",
        |state| crate::ai_connections::read_file(Path::new(&state.config.data_dir)).is_err()),
    file("blacklist.txt", "who is banned from the server or from a room",
        "If nobody is banned, the owner can say so in Admin › Rules overview, or write one line that begins with # into it.",
        |state| crate::blacklist::BlacklistManager::is_damaged_at(&state.config.blacklist_file)
            // Repaired on the disk alone: it still holds that only the owner gets in.
            || state.blacklist.try_read().is_ok_and(|bans| bans.as_ref().is_some_and(|bans| bans.is_unknown()))),
    file("bot_ai_sponsors.json", "who pays for which bot", "The owner can repair it on the Assistant page of a Project.",
        |state| state.bot_sponsors.file_is_damaged()),
    file("bot_post_policy.json", "in which rooms a bot may write without being asked",
        "Allowing a bot in a room again starts a new one.", |state| state.bot_policy.is_damaged()),
    file("bot_requests.json", "the AIs of members", "", |state| state.member_ais.file_is_damaged()),
    file("bots.json", "the bot accounts and the hashes of their keys", "",
        |state| crate::bot_registry::read_file(&at(state, "bots.json")).is_err()),
    file(crate::api::retention_policy::OLD_FILE, "how long each room keeps its messages", "", |_| false),
    file("community_setup.json", "the community set-up that is being built, and the last ones that were",
        "Rooms of a set-up that was not finished stay closed until it is repaired.", |state| state.community_setups.file_is_damaged()),
    file("conversation_bot_workspace.json", "in which private chats a bot may use shared work", "",
        |state| state.conversation_bots.file_is_damaged()),
    file(crate::conversation_hidden::OLD_FILE.name, "which private chats people deleted for themselves", "", |_| false),
    file("conversation_notes.json", "the shared notes of private chats", "",
        |state| !crate::api::conversation_notes::file_reads(&state.config.data_dir)),
    file(crate::api::e2ee::OLD_FILE.name, "the devices and rooms of the experimental encryption", "", |_| false),
    file("field_sessions_v1.json", "the sessions of the field pilot", "",
        |state| !crate::api::field::file_reads(&state.config.data_dir)),
    file("file_offer_policy.json", "who accepts direct file offers", "", |state| state.file_offers.file_is_damaged()),
    file("forum_extras.json", "the labels of the forums and the awards people gave there", "", |state| state.forum_extras.is_damaged()),
    file(crate::guest_places::FILE, "since when guests are away", "Their places wait again from the start.",
        |state| state.guest_places.file_is_damaged()),
    file("job_queue.json", "work that waits for helper machines", "The next start keeps a copy and begins a new one.",
        |state| crate::jobs::file_is_damaged(&at(state, "job_queue.json"))),
    file("join-invites-v1.json", "the invitations", "", |state| !crate::api::invites::file_reads(&state.config.data_dir)),
    file(crate::invite_notes::FILE, "who each invitation is for, how often it was opened and who joined with it",
        "Invitations work without it. The next new one starts it again.", |state| state.invite_notes.file_is_damaged()),
    file("lore_backups.json", "where the Git backups of Lore projects go, and the tokens for that",
        "Until then nothing is backed up to Git. If there is no backup, remove it, restart and set the Git backups up again.",
        |state| crate::sidecar_store::read::<serde_json::Map<String, serde_json::Value>>(&at(state, "lore_backups.json")).is_err()),
    file("lore_roles.json", "who may do what in Lore", "Saving a Lore role starts a new one.", |state| state.lore_roles.is_damaged()),
    file("node_registry.json", "the paired helper machines and the hashes of their secrets",
        "", |state| crate::nodes::file_is_damaged(&at(state, "node_registry.json"))),
    file("owner_handover.json", "when the server last got another owner, for the notice about old bot keys",
        "The next change of owner writes it anew. Until then, give each bot a new key to be sure.", |state| state.owner_handover.file_is_damaged()),
    file("service_endpoints.json", "the services on this machine that members may be given", "",
        |state| crate::api::service_access::file_is_damaged(&at(state, "service_endpoints.json"))),
    file("staff-password-resets-v1.json", "which passwords staff reset", "",
        |state| !crate::api::staff_resets::file_reads(&state.config.data_dir)),
    file(crate::invite_door::FILE, "which invitations let in somebody from another home",
        "The next such invitation starts a new one; make the open ones again.", |state| state.invite_door.file_is_damaged()),
    file("tailcat/keys.json", "the devices for private access and which of them are blocked", "",
        |state| state.tailcat.check_keys_readable().is_err()),
    file("upload_closings.json", "which files of deleted messages and rooms are still being closed or erased",
        "The next deleted message with a file starts a new one.", |state| state.pending_closings.file_is_damaged()),
    file("upload_registry.json", "whose each uploaded file is and which ones were closed",
        "", |state| crate::upload_registry::UploadRegistry::new_persistent(&state.config.data_dir).is_err()),
    file("voice_listen_only_speakers.json", "who may speak in a listen-only voice room", "",
        |state| !crate::api::voice_policy::speakers_file_reads(&state.config.data_dir)),
    file("voice_policies.json", "the rules of the voice rooms", "",
        |state| !crate::api::voice_policy::file_reads(&state.config.data_dir)),
    file("volunteer_boosters.json", "whether members may lend their connection for downloads",
        "Setting the switch again starts a new one.", |state| state.boosters.is_damaged()),
    file("web_push.json", "the devices that get notifications and the keys for that",
        "The next start keeps a copy and begins a new one.", |state| crate::push_store::file_is_damaged(&at(state, "web_push.json"))),
];

fn at(state: &AppState, name: &str) -> std::path::PathBuf {
    Path::new(&state.config.data_dir).join(name)
}

/// The files that cannot be read now. Reads all of them, so it runs aside.
pub async fn damaged(state: &AppState) -> Vec<&'static str> {
    // `block_in_place` would refuse a single-threaded runtime; the files are
    // small and an admin asks rarely, so give way between them instead.
    let mut names = Vec::new();
    for file in FILES {
        if state.seen_files.waits_for(file.name) || (file.is_damaged)(state) {
            names.push(file.name);
        }
        tokio::task::yield_now().await;
    }
    names
}

/// Why something could not be read, without a word of what is in it: an error
/// of the JSON reader may quote the file. What our own code says about it, the
/// outer links of the chain, is kept.
fn reason(error: &(dyn std::error::Error + 'static)) -> String {
    let mut link = Some(error);
    let mut said: Vec<String> = Vec::new();
    while let Some(error) = link {
        let io = error.downcast_ref::<std::io::Error>();
        let inside = io.and_then(|io| io.get_ref()).and_then(|inner| inner.downcast_ref());
        if let Some(json) = error.downcast_ref::<serde_json::Error>().or(inside) {
            said.push(match json.classify() {
                serde_json::error::Category::Io => "it could not be read from the disk".into(),
                serde_json::error::Category::Eof => "it ends too early".into(),
                _ if json.line() == 0 => "its content has the wrong shape".into(),
                _ => format!("it is damaged at line {}, column {}", json.line(), json.column()),
            });
            break;
        }
        said.push(error.to_string());
        link = error.source();
    }
    said.dedup();
    said.join(": ")
}

/// What an operator is told when `name` stops the start: which file, what it
/// is for, why, and what to do. `path` is where it lies.
pub fn stops_the_start(name: &str, path: &Path, error: impl Into<anyhow::Error>) -> anyhow::Error {
    let error = error.into();
    let known = FILES.iter().find(|file| file.name == name);
    let (holds, otherwise) = known.map_or(("data of an older version that is still to be taken over", ""), |file| (file.holds, file.otherwise));
    let otherwise = if otherwise.is_empty() { String::new() } else { format!(" {otherwise}") };
    anyhow::anyhow!(
        "Wabi did not start, because it cannot read the file {}: {}. It holds {holds}. The file was left as it is. \
         What you can do: make a copy of it, put the one from your newest backup in its place, and start again.{otherwise} \
         More: {MANUAL}.",
        path.display(), reason(error.as_ref()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_file_is_in_the_list_once() {
        let mut names: Vec<_> = FILES.iter().map(|file| file.name).collect();
        let all = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), all);
    }

    #[test]
    fn a_refusal_names_the_file_and_quotes_nothing_from_it() {
        #[derive(serde::Deserialize, Debug)]
        struct Shape { #[allow(dead_code)] keys: Vec<u32> }
        let secret = r#"{"keys": "wbt_a-secret-key"}"#;
        let error = serde_json::from_str::<Shape>(secret).unwrap_err();
        assert!(error.to_string().contains("wbt_"), "the reader itself quotes the file");
        for wrapped in [anyhow::Error::from(serde_json::from_str::<Shape>(secret).unwrap_err()), anyhow::Error::from(error).context("read bots")] {
            let told = stops_the_start("bots.json", Path::new("/data/bots.json"), wrapped).to_string();
            for part in ["/data/bots.json", "damaged at line 1", "hashes of their keys", "newest backup", "BACKUP_AND_RECOVERY.md"] {
                assert!(told.contains(part), "{part}: {told}");
            }
            assert!(!told.contains("wbt_"), "{told}");
        }
    }
}
