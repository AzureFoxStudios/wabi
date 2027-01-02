//! What ends, and what the new owner is told, when the server gets another
//! owner: a handover, the operator's reset, or a recovery code.
//!
//! What the former owner made and nobody used yet ends with it: invitations and
//! pairing codes for helper machines. Whoever and whatever is already in stays.
//!
//! Bot keys do not end: a bot that stops by surprise helps nobody. The former
//! owner may still have them, so the new owner is given the list of bots until
//! each has a new key or they say that they know. Saved is when the server changed
//! hands and which key each bot had then (`KeyMade`: never a key or its hash). The
//! list is worked out when it is asked for: the bots that still have that key. So a
//! clock that was wrong hides none.
//!
//! `<data_dir>/owner_handover.json`. Missing: nothing to tell. Unreadable: the
//! list cannot be given, and the next handover writes the file anew.

use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::sync::MutexGuard;

use crate::{
    bot_registry::{BotRegistry, KeyMade},
    error::{AppError, Result},
    nodes::NodeRegistry,
    sidecar_store::{SidecarError, SidecarStore},
    state::AppState,
};

pub const FILE: &str = "owner_handover.json";
pub const UNREADABLE: &str = "It cannot be read whether this server changed hands (owner_handover.json), so the bots whose key a former owner may still have cannot be listed. Give each bot a new key to be sure";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Handover {
    /// The new owner. The notice is for nobody else.
    #[serde(default)]
    owner_user_id: i64,
    #[serde(default)]
    at_micros: i64,
    /// They said that they know.
    #[serde(default)]
    known: bool,
    /// Which key each bot had. A note from before this was kept has none, and is read by
    /// the time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    keys: Option<BTreeMap<u64, KeyMade>>,
}

pub struct OwnerHandover {
    store: SidecarStore<Handover>,
    data_dir: String,
    invite_door: Arc<crate::invite_door::InviteDoor>,
    nodes: NodeRegistry,
    bots: BotRegistry,
    tailcat: Arc<wabi_tailcat::TailcatManager>,
    /// Held for reading by every request that changes the server's rules, from before it
    /// asks who the owner is until it has answered (`signed_in_body_middleware`), and for
    /// writing by a change of owner. It comes before every other lock.
    pub(crate) rule_saves: Arc<tokio::sync::RwLock<()>>,
}

/// How long a handover waits for a setting that is being saved, and how long a reset or a
/// recovery does. Those two go on afterwards all the same: they let somebody back in.
pub(crate) const SAVES_AT_MOST: Duration = Duration::from_secs(20);
const SAVES_BEFORE_A_RESCUE: Duration = Duration::from_secs(5);

/// What was noted before, to be put back when the server did not change hands
/// after all.
pub(crate) struct Before(Option<Handover>);

impl OwnerHandover {
    pub(crate) fn open(data_dir: &str, invite_door: Arc<crate::invite_door::InviteDoor>, nodes: NodeRegistry, bots: BotRegistry, tailcat: Arc<wabi_tailcat::TailcatManager>) -> Self {
        Self { store: SidecarStore::open(data_dir, FILE), data_dir: data_dir.into(), invite_door, nodes, bots, tailcat, rule_saves: Default::default() }
    }

    /// No setting is being saved while this is held. `None`: one still is, after this long.
    pub(crate) async fn no_rule_is_saved(&self, at_most: Duration) -> Option<tokio::sync::OwnedRwLockWriteGuard<()>> {
        tokio::time::timeout(at_most, self.rule_saves.clone().write_owned()).await.ok()
    }

    /// `no_rule_is_saved` where the change of owner must not fail.
    pub(crate) async fn no_rule_is_saved_or_go_on(&self) -> Option<tokio::sync::OwnedRwLockWriteGuard<()>> {
        let held = self.no_rule_is_saved(SAVES_BEFORE_A_RESCUE).await;
        if held.is_none() {
            tracing::warn!("a setting was still being saved while the server got another owner; look through the settings");
        }
        held
    }

    /// Call this right before the new owner is saved. The caller holds the lock
    /// of the invitations, so none can be used meanwhile, and refuses the
    /// handover on an error: the former owner must not keep what should end.
    pub(crate) async fn begin(&self, _grants: &MutexGuard<'_, ()>, former: i64, owner: i64) -> Result<Before> {
        let not_saved = |what: &str, error: String| {
            tracing::error!(%error, "{what} of the former owner could not be ended");
            AppError::Internal(format!("{what} could not be ended"))
        };
        let ended = crate::api::invites::end_all_of(&self.data_dir, &self.invite_door, former);
        // They stay ended when something below fails, so the door hears of it here already.
        self.tailcat.invitations_changed();
        ended?;
        self.nodes.expire_unused_tokens_of(former).await.map_err(|error| not_saved("The unused helper codes", error.to_string()))?;
        let before = Before(self.store.get().ok().map(|before| (*before).clone()));
        let next = Handover { owner_user_id: owner, at_micros: chrono::Utc::now().timestamp_micros(), known: false, keys: Some(self.bots.keys_made()) };
        self.store.update_or_replace(|saved| *saved = next).map_err(|error| not_saved("The note about bot keys", error.to_string()))?;
        Ok(before)
    }

    /// `begin` where the change of owner must not fail: somebody who was locked
    /// out gets back in, whatever else cannot be saved.
    pub(crate) async fn begin_anyway(&self, grants: &MutexGuard<'_, ()>, former: i64, owner: i64) -> Option<Before> {
        self.begin(grants, former, owner).await.inspect_err(|error| {
            tracing::error!(%error, "the server gets another owner, but not everything of the former one could be ended: cancel unused invitations and helper codes, and give each bot a new key");
        }).ok()
    }

    pub(crate) fn undo(&self, before: Before) {
        if let Before(Some(before)) = before {
            if let Err(error) = self.store.update_or_replace(|saved| *saved = before) {
                tracing::error!(%error, "the note about a handover that did not happen could not be taken back");
            }
        }
    }

    pub(crate) fn file_is_damaged(&self) -> bool {
        self.store.is_damaged()
    }

    /// "I know": nothing more is shown until the next handover.
    pub(crate) fn known(&self, owner: i64) -> std::result::Result<(), SidecarError> {
        self.store.update(|saved| if saved.owner_user_id == owner { saved.known = true })
    }
}

/// A bot whose key somebody who owned this server before may still have.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OldKey {
    bot_user_id: u64,
    username: String,
}

/// For the owner: the bots to renew. Bots that are switched off have no key, and
/// nobody was ever shown the key of a member's AI or of a connected AI app.
pub(crate) async fn old_keys(state: &AppState, owner: i64) -> Result<Vec<OldKey>> {
    use wabidb::engine::wabi_store::WabiStore;
    let saved = state.owner_handover.store.get().map_err(|_| AppError::ServiceUnavailable(UNREADABLE.into()))?;
    if saved.known || saved.owner_user_id != owner {
        return Ok(vec![]);
    }
    let old = match &saved.keys {
        Some(then) => state.bot_registry.keys_still(then).await,
        None => state.bot_registry.keys_older_than(saved.at_micros).await,
    };
    let mut bots = vec![];
    for (bot, key) in old {
        // Whose it is cannot be read: then it is named, to be on the safe side.
        if matches!(state.member_ais.of(bot), Ok(Some(_))) || state.ai_connections.holds_key(bot, &key).await {
            continue;
        }
        let username = state.wdb.get_user(bot).await?.map(|user| user.username).unwrap_or_default();
        bots.push(OldKey { bot_user_id: bot, username });
    }
    bots.sort_by(|a, b| a.username.to_lowercase().cmp(&b.username.to_lowercase()).then(a.bot_user_id.cmp(&b.bot_user_id)));
    Ok(bots)
}
