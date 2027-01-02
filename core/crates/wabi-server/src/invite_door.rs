//! Which invitations open the door of private access for somebody who has no
//! account yet (`wabi_tailcat::invited`).
//!
//! The key pair is made where the invitation is made. The server is told the
//! public half only; the private one travels in the message, and nothing here
//! ever sees it. This list ties each public half to its invitation. It is a file
//! of its own because an older version refuses a list of invitations with a
//! field it does not know, and then nobody would get in.

use crate::{
    api::invites::{self, Standing},
    error::{AppError, Result},
    sidecar_store::{SidecarError, SidecarStore},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const FILE: &str = "tailcat/invitations.json";

/// The list travels in the program's command line, which may be 32,000
/// characters on Windows.
const MOST_KEYS: usize = 200;
/// Who has just made an account can come back in for as long, if something went
/// wrong before their own device was let in.
const AFTER_JOINING: i64 = 3600;
/// Their own way in has worked once. A last request on the old one may still be out.
const AFTER_OWN_DEVICE: i64 = 120;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct List {
    keys: Vec<Entry>,
    /// Keys that are off the list, the oldest first (`short`): each still stands in
    /// somebody's message, so it never becomes a device.
    gone: Vec<String>,
}

/// Enough for years of invitations; the file stays below 200 kB.
const MOST_GONE: usize = 10_000;

/// Long enough to tell keys apart. A public key is no secret.
fn short(public_key: &str) -> String {
    hex::encode(&Sha256::digest(public_key.as_bytes())[..8])
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    invitation: String,
    public_key: String,
    ends_at: i64,
    /// It lets in one person; a link for a group lasts until its time is up.
    for_one: bool,
    /// Somebody joined with it.
    #[serde(default)]
    used: bool,
    /// Their account, when it was for one. `named_accounts` finds it by its name.
    #[serde(default)]
    joined_user_id: Option<i64>,
    /// It was taken back, or its maker gave the server away. Written here as well: the
    /// list of invitations forgets one whose time is up, and this list goes on longer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    ended: bool,
}

impl Entry {
    /// An invitation that was taken back, or whose maker no longer owns the
    /// server, opens nothing. One that was used is gone from the list of
    /// invitations once its own time is over.
    fn counts(&self, now: i64, invitation: Option<&Standing>, owner: Option<i64>) -> bool {
        !self.ended
            && self.ends_at > now
            && match invitation {
                Some(one) => !one.revoked && (self.used || owner == Some(one.made_by)),
                None => self.used,
            }
    }
}

pub(crate) struct InviteDoor {
    data_dir: String,
    list: SidecarStore<List>,
}

fn not_saved(error: SidecarError) -> AppError {
    AppError::Internal(format!("The key of the invitation: {error}"))
}

impl InviteDoor {
    pub(crate) fn open(data_dir: &str) -> Self {
        Self { data_dir: data_dir.into(), list: SidecarStore::open(data_dir, FILE) }
    }

    pub(crate) fn file_is_damaged(&self) -> bool {
        self.list.is_damaged()
    }

    /// Whether this key came with an invitation: it stands in a message, so it
    /// never becomes somebody's device.
    pub(crate) fn knows(&self, public_key: &str) -> bool {
        self.list.get().is_ok_and(|list| {
            list.keys.iter().any(|key| key.public_key == public_key) || list.gone.contains(&short(public_key))
        })
    }

    /// Call it before the invitation itself is saved: without one it opens nothing.
    /// Caller holds GRANTS.
    pub(crate) fn add(&self, invitation: &str, public_key: &str, ends_at: i64, for_one: bool, owner: i64) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        let invitations = invites::standing(&self.data_dir)?;
        let counts = |key: &Entry| key.counts(now, invitations.get(&key.invitation), Some(owner));
        // A damaged list opens nothing, so nothing is lost by a new one.
        self.list.update_or_replace(|list| {
            // One that was taken back stays listed until its time is up: it stands in
            // a message, so `knows` has to go on refusing it as a device. It takes no
            // room, and the invitation it belongs to can be made again.
            // So does one whose invitation is still listed: the owner can give that one more time.
            let List { keys, gone } = list;
            keys.retain(|key| {
                let stays = (key.ends_at > now || invitations.get(&key.invitation).is_some_and(|one| !one.revoked))
                    && (key.public_key != public_key || key.used || counts(key))
                    // The answer with its first key got lost, so nobody has that one.
                    && (key.invitation != invitation || key.used || key.ended);
                if !stays {
                    gone.push(short(&key.public_key));
                }
                stays
            });
            gone.drain(..gone.len().saturating_sub(MOST_GONE));
            if list.keys.iter().any(|key| key.public_key == public_key) {
                return Err(AppError::Conflict("This key belongs to another invitation".into()));
            }
            if list.keys.iter().filter(|key| counts(key)).count() >= MOST_KEYS {
                return Err(AppError::Conflict("Too many open invitations. Take one back first".into()));
            }
            list.keys.push(Entry { invitation: invitation.into(), public_key: public_key.into(), ends_at, for_one, used: false, joined_user_id: None, ended: false });
            Ok(())
        }).map_err(not_saved)?
    }

    /// Somebody is joining with it. The key goes on for a while, or it would cut
    /// off the very answer that says they are in. `spent`: nobody else comes with it.
    pub(crate) fn used(&self, invitation: &str, spent: bool) {
        let until = chrono::Utc::now().timestamp() + AFTER_JOINING;
        self.change(|key| key.invitation == invitation, |key| {
            key.used = true;
            key.ends_at = if spent { until } else { key.ends_at.max(until) };
        });
    }

    /// The invitation has another end or other places. Its key, if it has one, lasts
    /// as long and is anybody's again who comes with it.
    /// Caller holds GRANTS.
    pub(crate) fn renew(&self, invitation: &str, ends_at: i64, for_one: bool, owner: i64) -> Result<()> {
        // A damaged list opens nothing; the invitation itself goes on working at home.
        if !self.list.get().is_ok_and(|list| list.keys.iter().any(|key| key.invitation == invitation)) {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp();
        let invitations = invites::standing(&self.data_dir)?;
        self.list.update(|list| {
            let others = list.keys.iter().filter(|key| key.invitation != invitation && key.counts(now, invitations.get(&key.invitation), Some(owner))).count();
            if others >= MOST_KEYS {
                return Err(AppError::Conflict("Too many open invitations. Take one back first".into()));
            }
            for key in list.keys.iter_mut().filter(|key| key.invitation == invitation && !key.ended) {
                *key = Entry { ends_at, for_one, used: false, joined_user_id: None, ..key.clone() };
            }
            Ok(())
        }).map_err(not_saved)?
    }

    /// The invitation leaves the list. Whoever just joined with it keeps the way in for the
    /// usual while. Not after it was taken back: its key goes on opening nothing.
    pub(crate) fn forget(&self, invitation: &str, taken_back: bool) {
        let until = chrono::Utc::now().timestamp() + AFTER_JOINING;
        self.change(|key| key.invitation == invitation && (taken_back || key.ends_at > until), |key| {
            if taken_back { key.ended = true; } else { key.ends_at = until; }
        });
    }

    /// Every invitation that brought a key.
    pub(crate) fn invitations(&self) -> std::collections::HashSet<String> {
        self.list.get().map(|list| list.keys.iter().map(|key| key.invitation.clone()).collect()).unwrap_or_default()
    }

    pub(crate) fn joined(&self, invitation: &str, user_id: i64) {
        self.change(|key| key.invitation == invitation && key.for_one, |key| key.joined_user_id = Some(user_id));
    }

    /// This account came in with a device of its own, so the key ends soon. Not
    /// before: a device that is merely let in may not know where to dial yet, and
    /// the key is then the only way to ask.
    pub(crate) fn came_by_own_device(&self, user_id: i64) {
        let until = chrono::Utc::now().timestamp() + AFTER_OWN_DEVICE;
        self.change(|key| key.joined_user_id == Some(user_id) && key.ends_at > until, |key| key.ends_at = until);
    }

    /// These open nothing any more, whatever the list of invitations says later. Says
    /// whether there was one. An error when it could not be saved: then they still do.
    /// Caller holds GRANTS.
    pub(crate) fn end(&self, invitations: &[&str]) -> Result<bool> {
        self.end_these(|key| invitations.contains(&key.invitation.as_str()))
    }

    /// All of them, also the used ones: the server belongs to somebody else now.
    /// Caller holds GRANTS.
    pub(crate) fn end_all(&self) -> Result<bool> {
        self.end_these(|_| true)
    }

    fn end_these(&self, which: impl Fn(&Entry) -> bool) -> Result<bool> {
        // A list that cannot be read opens nothing, and the next invitation starts a new one.
        let Ok(list) = self.list.get() else { return Ok(false) };
        if !list.keys.iter().any(&which) {
            return Ok(false);
        }
        self.list
            .update(|list| list.keys.iter_mut().filter(|key| which(key)).for_each(|key| key.ended = true))
            .map_err(not_saved)?;
        Ok(true)
    }

    /// Never fails the caller: a key that cannot be changed ends at its old time.
    fn change(&self, which: impl Fn(&Entry) -> bool, how: impl Fn(&mut Entry)) {
        if !self.list.get().is_ok_and(|list| list.keys.iter().any(&which)) {
            return;
        }
        let changed = self.list.update(|list| list.keys.iter_mut().filter(|key| which(key)).for_each(how));
        if let Err(error) = changed {
            tracing::warn!(%error, "the key of an invitation keeps the time it had");
        }
    }

    /// The keys that open the door now. A list that cannot be read opens nothing,
    /// and the door asks again.
    pub(crate) fn open_keys(&self, owner: Option<i64>) -> anyhow::Result<Vec<wabi_tailcat::InvitedKey>> {
        let list = self.list.get().map_err(|error| anyhow::anyhow!("{error}"))?;
        if list.keys.is_empty() {
            return Ok(Vec::new());
        }
        let invitations = invites::standing(&self.data_dir).map_err(|error| anyhow::anyhow!("{error}"))?;
        let now = chrono::Utc::now().timestamp();
        Ok(list
            .keys
            .iter()
            .filter(|key| key.counts(now, invitations.get(&key.invitation), owner))
            .map(|key| wabi_tailcat::InvitedKey { public_key: key.public_key.clone(), ends_at: key.ends_at })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> Entry {
        Entry { invitation: "a".into(), public_key: "k".into(), ends_at: 100, for_one: true, used: false, joined_user_id: None, ended: false }
    }

    /// The list of invitations, each made by account 1.
    fn invitations(dir: &std::path::Path, ids: &[&str], revoked: bool) {
        // Private access has made it by then.
        std::fs::create_dir_all(dir.join("tailcat")).unwrap();
        let grants: Vec<_> = ids.iter().map(|id| serde_json::json!({"id": id, "digest": "", "createdBy": 1,
            "expiresAt": i64::MAX, "consumed": false, "revoked": revoked})).collect();
        std::fs::write(dir.join("join-invites-v1.json"), serde_json::json!({"version": 1, "grants": grants}).to_string()).unwrap();
    }

    #[test]
    fn a_key_counts_only_with_an_open_invitation_of_the_owner_or_right_after_joining() {
        let (mine, back) = (Standing { made_by: 1, revoked: false }, Standing { made_by: 1, revoked: true });
        let (fresh, used) = (entry(), Entry { used: true, ..entry() });
        let ended = Entry { used: true, ended: true, ..entry() };
        for (key, now, invitation, owner, counts) in [
            (&fresh, 99, Some(&mine), Some(1), true),
            (&fresh, 100, Some(&mine), Some(1), false),
            (&fresh, 99, Some(&mine), Some(2), false),
            (&fresh, 99, Some(&mine), None, false),
            (&fresh, 99, Some(&back), Some(1), false),
            (&fresh, 99, None, Some(1), false),
            (&used, 99, Some(&mine), Some(2), true),
            (&used, 99, None, Some(1), true),
            (&used, 99, Some(&back), Some(1), false),
            (&used, 100, None, Some(1), false),
            (&ended, 99, Some(&mine), Some(1), false),
            (&ended, 99, None, Some(1), false),
        ] {
            assert_eq!(key.counts(now, invitation, owner), counts, "used {} at {now} {owner:?}", key.used);
        }
    }

    #[test]
    fn a_used_key_goes_on_for_an_hour_and_ends_soon_after_the_own_device() {
        let dir = tempfile::tempdir().unwrap();
        invitations(dir.path(), &["one", "group"], false);
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        let now = chrono::Utc::now().timestamp();
        door.add("one", "nodekey:a", now + 9 * AFTER_JOINING, true, 1).unwrap();
        door.add("group", "nodekey:b", now + 9 * AFTER_JOINING, false, 1).unwrap();
        assert!(door.add("two", "nodekey:a", now + 60, true, 1).is_err(), "one key, one invitation");
        let ends = |n: usize| door.list.get().unwrap().keys[n].ends_at - now;
        for invitation in ["one", "group"] {
            door.used(invitation, invitation == "one");
            door.joined(invitation, 7);
        }
        assert!((AFTER_JOINING..AFTER_JOINING + 5).contains(&ends(0)));
        assert_eq!(ends(1), 9 * AFTER_JOINING, "others still come in with a link for a group");
        door.came_by_own_device(8);
        assert!(ends(0) >= AFTER_JOINING - 5, "another account's device changes nothing");
        door.came_by_own_device(7);
        assert!((AFTER_OWN_DEVICE..AFTER_OWN_DEVICE + 5).contains(&ends(0)));
        assert_eq!(ends(1), 9 * AFTER_JOINING);
        assert!(door.knows("nodekey:a") && !door.knows("nodekey:c"));
    }

    /// A link for a group goes on for an hour after its last guest, longer than the list
    /// of invitations knows it.
    #[test]
    fn one_that_was_taken_back_stays_so_when_its_time_is_up() {
        let dir = tempfile::tempdir().unwrap();
        invitations(dir.path(), &["group", "other"], false);
        let root = dir.path().to_str().unwrap();
        let door = InviteDoor::open(root);
        let soon = chrono::Utc::now().timestamp() + 2;
        door.add("group", "nodekey:a", soon, false, 1).unwrap();
        door.add("other", "nodekey:b", soon, false, 1).unwrap();
        for id in ["group", "other"] { door.used(id, false); }
        assert!(door.end(&["group"]).unwrap() && !door.end(&["unknown"]).unwrap());
        invitations(dir.path(), &[], false);
        for door in [&door, &InviteDoor::open(root)] {
            let open: Vec<_> = door.open_keys(Some(1)).unwrap().into_iter().map(|key| key.public_key).collect();
            assert_eq!(open, ["nodekey:b"], "whoever just joined with the other one can still come back");
            assert!(door.knows("nodekey:a"));
        }
        // Another owner: nobody comes back in, whoever used theirs.
        assert!(door.end_all().unwrap() && door.open_keys(Some(1)).unwrap().is_empty() && door.knows("nodekey:b"));
        // It could not be saved: said, and nothing claims that it ended.
        std::fs::write(dir.path().join(FILE), "broken").unwrap();
        assert!(door.end(&["other"]).is_err());
    }

    #[test]
    fn a_second_key_for_the_same_invitation_takes_the_place_of_one_nobody_has() {
        let dir = tempfile::tempdir().unwrap();
        invitations(dir.path(), &["one"], false);
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        let ends = chrono::Utc::now().timestamp() + 60;
        for key in ["nodekey:lost", "nodekey:sent"] { door.add("one", key, ends, true, 1).unwrap(); }
        let open: Vec<_> = door.open_keys(Some(1)).unwrap().into_iter().map(|key| key.public_key).collect();
        assert_eq!(open, ["nodekey:sent"]);
        assert!(door.knows("nodekey:lost"), "it was in an invitation once, so it never becomes a device");
    }

    /// Also when nobody had used it: its key stands in a message, so it never becomes a device.
    #[test]
    fn a_key_that_was_ended_is_known_and_shut_whatever_comes_after() {
        let dir = tempfile::tempdir().unwrap();
        invitations(dir.path(), &["one"], false);
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        let ends = chrono::Utc::now().timestamp() + 60;
        let open = || door.open_keys(Some(1)).unwrap().into_iter().map(|key| key.public_key).collect::<Vec<_>>();
        door.add("one", "nodekey:old", ends, true, 1).unwrap();
        assert!(door.end(&["one"]).unwrap());
        door.add("one", "nodekey:new", ends, true, 1).unwrap();
        assert!(door.knows("nodekey:old"));
        assert_eq!(open(), ["nodekey:new"]);
        door.renew("one", ends + 60, false, 1).unwrap();
        assert_eq!(open(), ["nodekey:new"], "more time opens only the living one");
    }

    #[test]
    fn one_that_was_taken_back_stays_shut_when_it_leaves_the_list() {
        let dir = tempfile::tempdir().unwrap();
        for (taken_back, open) in [(false, 1), (true, 0)] {
            invitations(dir.path(), &["group"], false);
            let door = InviteDoor::open(dir.path().to_str().unwrap());
            let key = format!("nodekey:{taken_back}");
            door.add("group", &key, chrono::Utc::now().timestamp() + 9 * AFTER_JOINING, false, 1).unwrap();
            door.used("group", false);
            invitations(dir.path(), &["group"], taken_back);
            door.forget("group", taken_back);
            invitations(dir.path(), &[], false);
            assert_eq!(door.open_keys(Some(1)).unwrap().len(), open, "taken back: {taken_back}");
            assert!(door.knows(&key), "it still stands in a message");
            std::fs::remove_file(dir.path().join(FILE)).unwrap();
        }
    }

    #[test]
    fn one_that_was_taken_back_takes_no_room_and_never_becomes_a_device() {
        let dir = tempfile::tempdir().unwrap();
        let ids: Vec<String> = (0..MOST_KEYS).map(|n| n.to_string()).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        invitations(dir.path(), &ids, false);
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        let ends = chrono::Utc::now().timestamp() + 60;
        for id in &ids {
            door.add(id, &format!("nodekey:{id}"), ends, true, 1).unwrap();
        }
        assert!(door.add("more", "nodekey:more", ends, true, 1).is_err(), "the list is full");
        invitations(dir.path(), &ids, true);
        door.add("more", "nodekey:more", ends, true, 1).unwrap();
        assert!(door.knows("nodekey:0"), "it still stands in a message");
        door.add("again", "nodekey:0", ends, true, 1).unwrap();
        // The time of the others is up, and the next invitation clears them out.
        door.list.update(|list| list.keys.iter_mut().filter(|key| key.invitation != "again").for_each(|key| key.ends_at = 0)).unwrap();
        door.add("later", "nodekey:later", ends, true, 1).unwrap();
        assert_eq!(door.list.get().unwrap().keys.len(), 2);
        assert!(door.knows("nodekey:1") && door.knows("nodekey:more") && !door.knows("nodekey:unknown"));
        // The list of invitations cannot be read for a moment: nothing opens, and it is said.
        std::fs::write(dir.path().join("join-invites-v1.json"), "broken").unwrap();
        assert!(door.open_keys(Some(1)).is_err());
        invitations(dir.path(), &["again"], false);
        assert_eq!(door.open_keys(Some(1)).unwrap().len(), 1);
    }

    #[test]
    fn a_damaged_list_opens_nothing_until_the_next_invitation_starts_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("tailcat")).unwrap();
        std::fs::write(dir.path().join(FILE), "broken").unwrap();
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        assert!(door.file_is_damaged() && door.open_keys(Some(1)).is_err());
        door.used("one", true);
        assert!(door.file_is_damaged(), "a mere note never writes over it");
        door.add("one", "nodekey:a", chrono::Utc::now().timestamp() + 60, true, 1).unwrap();
        assert!(!door.file_is_damaged() && door.knows("nodekey:a"));
    }
}
