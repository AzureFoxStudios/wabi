//! The account numbers the small files name.
//!
//! An account is numbered by the database entry that made it. When only the
//! database is put back from a backup, newer accounts are gone from it while the
//! files beside it still name them: a ban, a bot's key, who owns a file. The
//! next new account would get such a number and with it all of that. So the
//! database continues above the numbers found here
//! (`WabiDbConfig::numbers_in_use`).
//!
//! Only places that hold accounts are looked at, never what somebody wrote: a
//! device called "user-999999" must not move the numbers.
//!
//! A file that cannot be read adds nothing; what it means for the start is
//! decided elsewhere.

use serde_json::Value;
use std::{collections::BTreeSet, path::Path};

/// Those in the data folder.
pub fn beside_the_database(data_dir: &Path) -> BTreeSet<u64> {
    let mut found = BTreeSet::new();
    for file in crate::small_files::FILES.iter().filter(|file| file.name.ends_with(".json")) {
        let value = std::fs::read(data_dir.join(file.name)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        if let Some(value) = value {
            walk(&value, false, &mut found);
        }
    }
    found
}

/// Those, and the ones in the list of banned people, which can lie elsewhere.
pub fn all(data_dir: &Path, blacklist: &Path) -> BTreeSet<u64> {
    let mut found = beside_the_database(data_dir);
    for line in std::fs::read_to_string(blacklist).unwrap_or_default().lines() {
        let mut parts = line.trim().split('|').map(str::trim);
        let account = match (parts.next(), parts.next()) {
            (Some("user"), Some(user)) => Some(user),
            (Some("channel_ban" | "channel_timeout"), Some(value)) => value.rsplit_once(':').map(|(_, user)| user),
            _ => None,
        };
        found.extend(account.and_then(|text| text.parse::<u64>().ok()));
    }
    found
}

/// `names_accounts`: the value stands under a name that says so.
fn walk(value: &Value, names_accounts: bool, found: &mut BTreeSet<u64>) {
    match value {
        Value::Number(number) if names_accounts => found.extend(number.as_u64()),
        Value::String(text) if names_accounts => found.extend(text.parse::<u64>().ok()),
        Value::Array(items) => items.iter().for_each(|item| walk(item, names_accounts, found)),
        Value::Object(fields) => {
            for (name, value) in fields {
                // Maps by account, `{"17": ...}`, and by private chat.
                found.extend(name.parse::<u64>().ok());
                in_chat_id(name, found);
                if let (true, Value::String(id)) = (ends_with_one_of(name, &["channelid", "chatid", "roomid"]), value) {
                    in_chat_id(id, found);
                }
                // `{"albumAgreements": {"<chat>": [17, 18]}}`
                walk(value, is_account_name(name) || (names_accounts && value.is_array()), found);
            }
        }
        _ => {}
    }
}

fn ends_with_one_of(name: &str, ends: &[&str]) -> bool {
    let name: String = name.chars().filter(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_lowercase()).collect();
    ends.iter().any(|end| name.ends_with(end))
}

/// `userId`, `member_user_ids`, `changedBy`, `keeper` and the like. Times and
/// sizes stand under other names.
fn is_account_name(name: &str) -> bool {
    ends_with_one_of(name, &[
        "user", "users", "userid", "userids", "by", "owner", "ownerid", "actor", "keeper", "sponsor", "member", "members", "uploader",
        "uploaderid", "author", "deleter", "speakers", "maker", "issuer", "welcomepending", "albumagreements",
    ])
}

/// Private chats are named after both people: `dm-user-17-user-18`.
fn in_chat_id(id: &str, found: &mut BTreeSet<u64>) {
    if id.len() <= 200 && (id.starts_with("user-") || id.starts_with("dm-")) {
        found.extend(id.split('-').filter_map(|part| part.parse::<u64>().ok()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn highest_in(name: &str, text: &str) -> u64 {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("tailcat")).unwrap();
        std::fs::write(dir.path().join(name), text).unwrap();
        all(dir.path(), &dir.path().join("blacklist.txt")).last().copied().unwrap_or(0)
    }

    #[test]
    fn accounts_are_found_and_times_are_not() {
        for (name, text, expected) in [
            ("bots.json", r#"{"bots":{"41":{"bot_user_id":41,"created_at_micros":1700000000000000}}}"#, 41),
            ("bot_requests.json", r#"[{"memberUserId":7,"botUserId":"52","askedAt":1700000000}]"#, 52),
            ("conversation_hidden.json", r#"{"channels":{"dm-user-8-user-63":{"8":{"at":1700000000000000}}}}"#, 63),
            ("server_center.json", r#"{"reports":[{"targetUserId":70,"count":900}],"rulesAcknowledged":{"71":3}}"#, 71),
            ("blacklist.txt", "# a comment\nuser|80|spam|0\nchannel_ban:x|1|y\nchannel_timeout|room:81|loud|1700000000\nip|192.0.2.1|x|0\n", 81),
            ("upload_registry.json", r#"{"files":{"a.png":{"uploaderId":82,"size":900}}}"#, 82),
            ("upload_closings.json", r#"{"closings":[{"author":83}]}"#, 83),
            ("server_center.json", r#"{"welcomePending":[84]}"#, 84),
            ("e2ee_state.json", r#"{"albumAgreements":{"group-900":[85]}}"#, 85),
            ("tailcat/keys.json", r#"[{"user_id":86,"public_key":"nodekey:900"}]"#, 86),
            ("tailcat/invitations.json", r#"{"keys":[{"publicKey":"900","endsAt":1700000000,"joinedUserId":88}]}"#, 88),
            ("join-invites-v1.json", r#"{"grants":[{"channelId":"dm-user-87-user-3","max_uses":900}]}"#, 87),
            // What a person can choose is not looked at.
            ("web_push.json", r#"{"subscriptions":{"https://push.example/9":{"user_id":5,"device_id":"user-900","label":"dm-900"}}}"#, 5),
            ("admin_policies.json", r#"{"bots_paused":{"paused":true,"changedBy":90,"changedAt":"2026-01-01T00:00:00Z"}}"#, 90),
            ("bots.json", "half a fi", 0),
        ] {
            assert_eq!(highest_in(name, text), expected, "{name} {text}");
        }
        assert!(all(Path::new("/not/there"), Path::new("/not/there")).is_empty());
    }
}
