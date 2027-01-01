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

pub(crate) const FILE: &str = "tailcat/invitations.json";

/// The list travels in the program's command line, which may be 32,000
/// characters on Windows.
const MOST_KEYS: usize = 200;
/// Who has just made an account can come back in for as long, if something went
/// wrong before their own device was let in.
const AFTER_JOINING: i64 = 3600;
/// Enough to fetch the members' address and change over.
const AFTER_OWN_DEVICE: i64 = 120;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct List {
    keys: Vec<Entry>,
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
}

impl Entry {
    /// An invitation that was taken back, or whose maker no longer owns the
    /// server, opens nothing. One that was used is gone from the list of
    /// invitations once its own time is over.
    fn counts(&self, now: i64, invitation: Option<&Standing>, owner: Option<i64>) -> bool {
        self.ends_at > now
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
        self.list.get().is_ok_and(|list| list.keys.iter().any(|key| key.public_key == public_key))
    }

    /// Call it before the invitation itself is saved: without one it opens nothing.
    pub(crate) fn add(&self, invitation: &str, public_key: &str, ends_at: i64, for_one: bool) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        // A damaged list opens nothing, so nothing is lost by a new one.
        self.list.update_or_replace(|list| {
            list.keys.retain(|key| key.ends_at > now);
            if list.keys.iter().any(|key| key.public_key == public_key) {
                return Err(AppError::Conflict("This key belongs to another invitation".into()));
            }
            if list.keys.len() >= MOST_KEYS {
                return Err(AppError::Conflict("Too many open invitations. Take one back first".into()));
            }
            list.keys.push(Entry { invitation: invitation.into(), public_key: public_key.into(), ends_at, for_one, used: false, joined_user_id: None });
            Ok(())
        }).map_err(not_saved)?
    }

    /// Somebody is joining with it. The key goes on for a while, or it would cut
    /// off the very answer that says they are in.
    pub(crate) fn used(&self, invitation: &str) {
        let until = chrono::Utc::now().timestamp() + AFTER_JOINING;
        self.change(|key| key.invitation == invitation, |key| {
            key.used = true;
            key.ends_at = if key.for_one { until } else { key.ends_at.max(until) };
        });
    }

    pub(crate) fn joined(&self, invitation: &str, user_id: i64) {
        self.change(|key| key.invitation == invitation && key.for_one, |key| key.joined_user_id = Some(user_id));
    }

    /// This account's own device is let in now. Answers whether a key ends sooner.
    pub(crate) fn has_own_device(&self, user_id: i64) -> bool {
        let until = chrono::Utc::now().timestamp() + AFTER_OWN_DEVICE;
        self.change(|key| key.joined_user_id == Some(user_id) && key.ends_at > until, |key| key.ends_at = until)
    }

    /// Never fails the caller: a key that cannot be changed ends at its old time.
    fn change(&self, which: impl Fn(&Entry) -> bool, how: impl Fn(&mut Entry)) -> bool {
        if !self.list.get().is_ok_and(|list| list.keys.iter().any(&which)) {
            return false;
        }
        let changed = self.list.update(|list| list.keys.iter_mut().filter(|key| which(key)).for_each(how));
        if let Err(error) = &changed {
            tracing::warn!(%error, "the key of an invitation keeps the time it had");
        }
        changed.is_ok()
    }

    /// The keys that open the door now. A list that cannot be read opens nothing.
    pub(crate) fn open_keys(&self, owner: Option<i64>) -> Vec<wabi_tailcat::InvitedKey> {
        let Ok(list) = self.list.get() else { return Vec::new() };
        if list.keys.is_empty() {
            return Vec::new();
        }
        let Ok(invitations) = invites::standing(&self.data_dir) else { return Vec::new() };
        let now = chrono::Utc::now().timestamp();
        list.keys
            .iter()
            .filter(|key| key.counts(now, invitations.get(&key.invitation), owner))
            .map(|key| wabi_tailcat::InvitedKey { public_key: key.public_key.clone(), ends_at: key.ends_at })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> Entry {
        Entry { invitation: "a".into(), public_key: "k".into(), ends_at: 100, for_one: true, used: false, joined_user_id: None }
    }

    #[test]
    fn a_key_counts_only_with_an_open_invitation_of_the_owner_or_right_after_joining() {
        let (mine, back) = (Standing { made_by: 1, revoked: false }, Standing { made_by: 1, revoked: true });
        let (fresh, used) = (entry(), Entry { used: true, ..entry() });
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
        ] {
            assert_eq!(key.counts(now, invitation, owner), counts, "used {} at {now} {owner:?}", key.used);
        }
    }

    #[test]
    fn a_used_key_goes_on_for_an_hour_and_ends_soon_after_the_own_device() {
        let dir = tempfile::tempdir().unwrap();
        // Private access has made it by then.
        std::fs::create_dir(dir.path().join("tailcat")).unwrap();
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        let now = chrono::Utc::now().timestamp();
        door.add("one", "nodekey:a", now + 9 * AFTER_JOINING, true).unwrap();
        door.add("group", "nodekey:b", now + 9 * AFTER_JOINING, false).unwrap();
        assert!(door.add("two", "nodekey:a", now + 60, true).is_err(), "one key, one invitation");
        let ends = |n: usize| door.list.get().unwrap().keys[n].ends_at - now;
        for invitation in ["one", "group"] {
            door.used(invitation);
            door.joined(invitation, 7);
        }
        assert!((AFTER_JOINING..AFTER_JOINING + 5).contains(&ends(0)));
        assert_eq!(ends(1), 9 * AFTER_JOINING, "others still come in with a link for a group");
        assert!(!door.has_own_device(8));
        assert!(door.has_own_device(7));
        assert!((AFTER_OWN_DEVICE..AFTER_OWN_DEVICE + 5).contains(&ends(0)));
        assert_eq!(ends(1), 9 * AFTER_JOINING);
        assert!(door.knows("nodekey:a") && !door.knows("nodekey:c"));
    }

    #[test]
    fn a_damaged_list_opens_nothing_until_the_next_invitation_starts_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("tailcat")).unwrap();
        std::fs::write(dir.path().join(FILE), "broken").unwrap();
        let door = InviteDoor::open(dir.path().to_str().unwrap());
        assert!(door.file_is_damaged() && door.open_keys(Some(1)).is_empty());
        door.used("one");
        assert!(door.file_is_damaged(), "a mere note never writes over it");
        door.add("one", "nodekey:a", chrono::Utc::now().timestamp() + 60, true).unwrap();
        assert!(!door.file_is_damaged() && door.knows("nodekey:a"));
    }
}
