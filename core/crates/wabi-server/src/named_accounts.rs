//! The highest account number the small files name.
//!
//! An account is numbered by the database entry that made it. When only the
//! database is put back from a backup, newer accounts are gone from it while the
//! files beside it still name them: a ban, a bot's key, who owns a file. The
//! next new account would get such a number and with it all of that. So the
//! database continues above every number found here
//! (`WabiDbConfig::commit_seq_floor`).
//!
//! A file that cannot be read adds nothing; what it means for the start is
//! decided elsewhere.

use serde_json::Value;
use std::path::Path;

/// No server comes near this many entries; a larger number is a typing error or
/// something else than an account, and following it would waste the numbers.
const PLAUSIBLE: u64 = 1_000_000_000_000;

pub fn highest(data_dir: &Path, blacklist: &Path) -> u64 {
    let mut found = 0;
    for file in crate::small_files::FILES.iter().filter(|file| file.name.ends_with(".json")) {
        let value = std::fs::read(data_dir.join(file.name)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        if let Some(value) = value {
            walk(&value, false, &mut found);
        }
    }
    for line in std::fs::read_to_string(blacklist).unwrap_or_default().lines() {
        let mut parts = line.trim().split('|').map(str::trim);
        let account = match (parts.next(), parts.next()) {
            (Some("user"), Some(user)) => Some(user),
            (Some("channel_ban" | "channel_timeout"), Some(value)) => value.rsplit_once(':').map(|(_, user)| user),
            _ => None,
        };
        note(account.and_then(|text| text.parse().ok()), &mut found);
    }
    found
}

fn note(number: Option<u64>, found: &mut u64) {
    if let Some(number) = number.filter(|number| *number <= PLAUSIBLE) {
        *found = (*found).max(number);
    }
}

/// `names_accounts`: the value stands under a name that says so.
fn walk(value: &Value, names_accounts: bool, found: &mut u64) {
    match value {
        Value::Number(number) if names_accounts => note(number.as_u64(), found),
        Value::String(text) => {
            if names_accounts {
                note(text.parse().ok(), found);
            }
            in_text(text, found);
        }
        Value::Array(items) => items.iter().for_each(|item| walk(item, names_accounts, found)),
        Value::Object(fields) => {
            for (name, value) in fields {
                // Maps by account: `{"17": ...}`.
                note(name.parse().ok(), found);
                in_text(name, found);
                walk(value, is_account_name(name), found);
            }
        }
        _ => {}
    }
}

/// `userId`, `member_user_ids`, `changedBy`, `keeper` and the like. Times and
/// sizes stand under other names.
fn is_account_name(name: &str) -> bool {
    let name: String = name.chars().filter(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_lowercase()).collect();
    ["user", "users", "userid", "userids", "by", "byuserid", "owner", "ownerid", "actor", "keeper", "sponsor", "member", "members", "uploader", "speakers", "maker", "issuer"]
        .iter()
        .any(|end| name.ends_with(end))
}

/// `user-17`, and private chats, which are named after both people.
fn in_text(text: &str, found: &mut u64) {
    if text.len() > 200 || !(text.starts_with("user-") || text.starts_with("dm-")) {
        return;
    }
    text.split('-').for_each(|part| note(part.parse().ok(), found));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn highest_in(name: &str, text: &str) -> u64 {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(name), text).unwrap();
        highest(dir.path(), &dir.path().join("blacklist.txt"))
    }

    #[test]
    fn accounts_are_found_and_times_are_not() {
        for (name, text, expected) in [
            ("bots.json", r#"{"bots":{"41":{"bot_user_id":41,"created_at_micros":1700000000000000}}}"#, 41),
            ("bot_requests.json", r#"[{"memberUserId":7,"botUserId":"52","askedAt":1700000000}]"#, 52),
            ("conversation_hidden.json", r#"{"channels":{"dm-user-8-user-63":{"8":{"at":1700000000000000}}}}"#, 63),
            ("server_center.json", r#"{"reports":[{"targetUserId":70,"count":900}],"rulesAcknowledged":{"71":3}}"#, 71),
            ("blacklist.txt", "# a comment\nuser|80|spam|0\nchannel_ban:x|1|y\nchannel_timeout|room:81|loud|1700000000\nip|192.0.2.1|x|0\n", 81),
            ("blacklist.txt", "user|9007199254740991|a typing error|0\n", 0),
            ("admin_policies.json", r#"{"bots_paused":{"paused":true,"changedBy":90,"changedAt":"2026-01-01T00:00:00Z"}}"#, 90),
            ("bots.json", "half a fi", 0),
        ] {
            assert_eq!(highest_in(name, text), expected, "{name} {text}");
        }
        assert_eq!(highest(Path::new("/not/there"), Path::new("/not/there")), 0);
    }
}
