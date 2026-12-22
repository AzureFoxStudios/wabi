//! Asks the LiveKit Media Nodes to take people out of calls (experimental).
//!
//! Ending somebody's sign-in closes their connection to Wabi, but a LiveKit call
//! runs between their device and the Media Node. So the server queues a job that
//! names who has to leave, and `scripts/wabi-media-node.py` carries it out and
//! keeps them out for a while. None of this was tried against a real LiveKit
//! server.
//!
//! A sign-out, a ban or a kick never waits for any of this and never fails
//! because of it. What cannot be queued is logged. A server that stops within a
//! moment of the sign-out loses the job.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Mutex, OnceLock},
    time::Duration,
};

use serde_json::{json, Value};
use wabidb::projections::auth_revocations::Operation;

use crate::{
    api::{
        media_node_catalog,
        media_permissions::{livekit_account_prefix, livekit_sign_in_tag},
    },
    instance_operations::InstanceOperations,
    jobs::JobQueue,
    media::{tenant_room_name, MediaRoom, MediaRoomRegistry, MediaRoomStatus},
    nodes::{NodeRegistry, NodeStatus},
    state::{AppState, RevocationStore},
};

/// What one job may name. The Media Node refuses a job that holds more
/// (MAX_REMOVAL_ROOMS, MAX_REMOVAL_TAGS and MAX_REMOVAL_IDENTITIES there).
const ROOMS_PER_JOB: usize = 64;
const NAMES_PER_JOB: usize = 8;

/// How long sign-outs are collected before they are queued. Closing guest access
/// signs guests out one by one; together they need an eighth of the jobs.
const COLLECT_FOR: Duration = Duration::from_millis(200);

const MAY_STILL_BE_IN_CALL: &str = "the person may still be in a LiveKit call";

/// Whose devices have to leave.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemovalScope {
    /// The devices of these sign-ins, by tag (`livekit_sign_in_tag`).
    SignIns { tags: Vec<String> },
    /// Every device of one account, except those of the sign-ins to keep.
    Account { user_id: i64, keep_tags: Vec<String> },
    Everyone,
}

/// Whose sign-ins a stored credential change ended, or `None` when it ended none.
/// Trading a refresh token for a new one also stores a revoked token: that is no
/// sign-out.
pub fn scope_for(operation: &Operation) -> Option<RemovalScope> {
    match operation {
        Operation::Token { jti, .. } => {
            let sign_in = jti.strip_prefix(RevocationStore::sign_in_revocation_key("").as_str())?;
            Some(RemovalScope::SignIns { tags: vec![livekit_sign_in_tag(Some(sign_in))] })
        }
        Operation::UserFloor { user_id, exempt_jtis, .. } => {
            let keep_tags: Option<Vec<String>> = exempt_jtis
                .iter()
                .map(|jti| RevocationStore::sign_in_of(jti).map(|one| livekit_sign_in_tag(Some(one))))
                .collect();
            if keep_tags.is_none() {
                // Its devices cannot be told from the others, and nobody may be
                // thrown out of their own call for changing their password.
                tracing::warn!(
                    "other devices were signed out from a sign-in made before sign-in ids; \
                     nobody was taken out of a LiveKit call, and {MAY_STILL_BE_IN_CALL}"
                );
            }
            Some(RemovalScope::Account { user_id: *user_id, keep_tags: keep_tags? })
        }
        Operation::GlobalFloor { .. } => Some(RemovalScope::Everyone),
        _ => None,
    }
}

/// One room as the Media Node knows it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Room {
    node_id: String,
    tenant_namespace: String,
    room_id: String,
    external_room_name: String,
}

impl Room {
    fn of(room: &MediaRoom) -> Option<Self> {
        Some(Self {
            node_id: room.assigned_node_id.clone()?,
            tenant_namespace: room.tenant_namespace.clone(),
            room_id: room.room_id.clone(),
            external_room_name: room.external_room_name.clone(),
        })
    }

    /// Whether the node will take this room (`_require_own_room` there). It refuses
    /// the whole job for one room it does not know, and then nobody is removed.
    fn acceptable(&self) -> bool {
        let id = self.room_id.strip_prefix("room-").unwrap_or("");
        !id.is_empty()
            && !id.contains("room-")
            && !self.tenant_namespace.is_empty()
            && self.external_room_name == tenant_room_name(&self.tenant_namespace, &self.room_id)
    }

    fn payload(&self) -> Value {
        json!({
            "tenantNamespace": self.tenant_namespace,
            "roomId": self.room_id,
            "externalRoomName": self.external_room_name,
        })
    }
}

/// The people one job names, all signed out in the same second.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct People {
    cutoff_at: i64,
    tags: Vec<String>,
    accounts: Vec<i64>,
    keep_tags: Vec<String>,
    everyone: bool,
}

/// Put sign-outs together in as few jobs as possible. Only sign-outs of the same
/// second share a job: with a later cut-off, a person who came back in between
/// would be thrown out again.
fn people_per_job(signed_out: Vec<(i64, RemovalScope)>) -> Vec<People> {
    let mut seconds: BTreeMap<i64, (Vec<String>, Vec<i64>, Vec<People>)> = BTreeMap::new();
    for (cutoff_at, scope) in signed_out {
        let (tags, accounts, alone) = seconds.entry(cutoff_at).or_default();
        let mut own = People { cutoff_at, ..Default::default() };
        match scope {
            RemovalScope::SignIns { tags: more } => {
                tags.extend(more);
                continue;
            }
            RemovalScope::Account { user_id, keep_tags } if keep_tags.is_empty() => {
                accounts.push(user_id);
                continue;
            }
            // What a job keeps, it keeps for everybody it names.
            RemovalScope::Account { user_id, keep_tags } => {
                own.accounts = vec![user_id];
                own.keep_tags = keep_tags;
            }
            RemovalScope::Everyone => own.everyone = true,
        }
        if !alone.contains(&own) {
            alone.push(own);
        }
    }
    let mut jobs = Vec::new();
    for (cutoff_at, (mut tags, mut accounts, alone)) in seconds {
        jobs.extend(alone);
        tags.sort_unstable();
        tags.dedup();
        accounts.sort_unstable();
        accounts.dedup();
        for tags in tags.chunks(NAMES_PER_JOB) {
            jobs.push(People { cutoff_at, tags: tags.to_vec(), ..Default::default() });
        }
        for accounts in accounts.chunks(NAMES_PER_JOB) {
            jobs.push(People { cutoff_at, accounts: accounts.to_vec(), ..Default::default() });
        }
    }
    jobs
}

fn waiting() -> &'static Mutex<HashMap<String, Vec<(i64, RemovalScope)>>> {
    static WAITING: OnceLock<Mutex<HashMap<String, Vec<(i64, RemovalScope)>>>> = OnceLock::new();
    WAITING.get_or_init(Mutex::default)
}

/// Everything needed to queue a removal without the rest of the server.
#[derive(Clone)]
pub struct LivekitRemovals {
    jobs: JobQueue,
    rooms: MediaRoomRegistry,
    nodes: NodeRegistry,
    operations: InstanceOperations,
    data_dir: String,
}

impl AppState {
    pub fn livekit_removals(&self) -> LivekitRemovals {
        LivekitRemovals {
            jobs: self.job_queue.clone(),
            rooms: self.media_registry.clone(),
            nodes: self.node_registry.clone(),
            operations: self.instance_operations.clone(),
            data_dir: self.config.data_dir.clone(),
        }
    }
}

impl LivekitRemovals {
    /// Queue what a stored sign-out asks for; most credential changes ask nothing.
    /// Call it while the credential write guard is held: a join token is admitted
    /// under the read guard, so its time is then clearly before or after this one.
    pub fn credentials_changed(&self, operation: &Operation) {
        if let Some(scope) = scope_for(operation) {
            self.signed_out(scope, chrono::Utc::now().timestamp());
        }
    }

    /// Queue the removal of people who were signed out at `cutoff_at` (unix
    /// seconds). Returns at once; nothing waits for the work or hears of it.
    pub fn signed_out(&self, scope: RemovalScope, cutoff_at: i64) {
        waiting()
            .lock()
            .expect("LiveKit removals")
            .entry(self.data_dir.clone())
            .or_default()
            .push((cutoff_at, scope));
        let this = self.clone();
        self.operations.spawn(async move {
            tokio::time::sleep(COLLECT_FOR).await;
            // The first of these tasks to wake takes what all of them brought.
            let collected = waiting().lock().expect("LiveKit removals").remove(&this.data_dir);
            if let Some(collected) = collected {
                this.queue(people_per_job(collected)).await;
            }
        });
    }

    async fn queue(&self, people: Vec<People>) {
        let rooms = self.livekit_rooms().await;
        let mut payloads = Vec::new();
        for people in &people {
            for (node_id, rooms) in &rooms {
                for rooms in rooms.chunks(ROOMS_PER_JOB) {
                    payloads.push(sign_out_payload(node_id, rooms, people));
                }
            }
        }
        self.submit(payloads).await;
    }

    /// This server's open rooms on LiveKit nodes, by node, the newest first.
    async fn livekit_rooms(&self) -> BTreeMap<String, Vec<Room>> {
        let mut open = self.rooms.list_rooms().await;
        open.retain(|room| matches!(room.status, MediaRoomStatus::Assigned | MediaRoomStatus::Active));
        open.sort_by(|a, b| b.assigned_at.cmp(&a.assigned_at).then_with(|| a.room_id.cmp(&b.room_id)));
        self.reachable(open.iter().filter_map(Room::of).collect()).await
    }

    /// Group rooms by node, and leave out what no job can reach.
    async fn reachable(&self, rooms: Vec<Room>) -> BTreeMap<String, Vec<Room>> {
        let nodes = self.nodes.list_nodes().await;
        let catalog = media_node_catalog::global(&self.data_dir);
        let mut by_node: BTreeMap<String, Vec<Room>> = BTreeMap::new();
        let mut lost = 0;
        for room in rooms {
            let livekit = catalog
                .get(&room.node_id)
                .await
                .is_some_and(|record| record.advertisement.provider == "livekit");
            if !livekit {
                continue;
            }
            let paired = nodes
                .iter()
                .any(|node| node.node_id == room.node_id && node.status != NodeStatus::Revoked);
            if paired && room.acceptable() {
                by_node.entry(room.node_id.clone()).or_default().push(room);
            } else {
                lost += 1;
            }
        }
        if lost > 0 {
            tracing::warn!(
                "{lost} LiveKit room(s) are on a Media Node that was revoked, or have an old name \
                 the node refuses; no removal could be queued for them, and {MAY_STILL_BE_IN_CALL}"
            );
        }
        by_node
    }

    async fn submit(&self, payloads: Vec<Value>) {
        if payloads.is_empty() {
            return;
        }
        let count = payloads.len();
        match self.jobs.submit_removals(payloads).await {
            Ok(()) => tracing::info!("queued {count} LiveKit removal job(s)"),
            Err(error) => tracing::warn!(
                "{count} LiveKit removal job(s) could not be saved and are lost if this server stops \
                 before a Media Node takes them; then {MAY_STILL_BE_IN_CALL}: {error}"
            ),
        }
    }
}

/// The job as `validate_removal_payload` in scripts/wabi-media-node.py reads it.
/// The node refuses a field it does not know.
fn sign_out_payload(node_id: &str, rooms: &[Room], people: &People) -> Value {
    // Servers before this one signed the bare account name. With a sign-in to
    // keep, it may be that one's own device, and a name in a job always counts.
    let identities: Vec<String> = if people.keep_tags.is_empty() {
        people.accounts.iter().map(|id| format!("user:{id}")).collect()
    } else {
        Vec::new()
    };
    json!({
        "operation": "remove_participants",
        "assignedNodeId": node_id,
        "cutoffAt": people.cutoff_at,
        "rooms": rooms.iter().map(Room::payload).collect::<Vec<_>>(),
        "signInTags": people.tags,
        "accountPrefixes": people.accounts.iter().map(|id| livekit_account_prefix(*id)).collect::<Vec<_>>(),
        "everyone": people.everyone,
        "identities": identities,
        "keepSignInTags": people.keep_tags,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIGN_IN: &str = "0b9d4c1e-6a52-4d0e-9a53-2f1c7c1d8e44";

    fn floor(exempt: &[&str]) -> Operation {
        Operation::UserFloor {
            user_id: 7,
            floor: 1,
            exempt_jtis: exempt.iter().map(|jti| jti.to_string()).collect(),
            clear_legacy: true,
        }
    }

    fn account(user_id: i64) -> RemovalScope {
        RemovalScope::Account { user_id, keep_tags: vec![] }
    }

    #[test]
    fn only_an_ended_sign_in_takes_somebody_out() {
        let tag = livekit_sign_in_tag(Some(SIGN_IN));
        let token = |jti: String| Operation::Token { jti, expires_at: 1 };
        assert_eq!(
            scope_for(&token(RevocationStore::sign_in_revocation_key(SIGN_IN))),
            Some(RemovalScope::SignIns { tags: vec![tag.clone()] })
        );
        // Every refresh stores one of these.
        assert_eq!(scope_for(&token(format!("{SIGN_IN}.token"))), None);
        assert_eq!(scope_for(&token(uuid::Uuid::new_v4().to_string())), None);
        assert_eq!(scope_for(&floor(&[])), Some(account(7)));
        assert_eq!(
            scope_for(&floor(&[&format!("{SIGN_IN}.token")])),
            Some(RemovalScope::Account { user_id: 7, keep_tags: vec![tag] })
        );
        // The kept sign-in cannot be named, so nobody is taken out.
        assert_eq!(scope_for(&floor(&["a-token-without-a-sign-in"])), None);
        assert_eq!(scope_for(&Operation::GlobalFloor { epoch: 1 }), Some(RemovalScope::Everyone));
        for other in [
            Operation::LegacyUser { user_id: 7 },
            Operation::ClearLegacyUser { user_id: 7 },
            Operation::PruneToken { jti: "signin:x".into(), expires_at: 1, cutoff: 1 },
            Operation::Initialize,
        ] {
            assert_eq!(scope_for(&other), None, "{other:?}");
        }
    }

    #[test]
    fn a_mass_sign_out_needs_an_eighth_of_the_jobs() {
        let jobs = people_per_job((1..=500).map(|id| (100, account(id))).collect());
        assert_eq!(jobs.len(), 63);
        assert!(jobs.iter().all(|job| job.accounts.len() <= NAMES_PER_JOB));
        assert_eq!(jobs.iter().map(|job| job.accounts.len()).sum::<usize>(), 500);
    }

    #[test]
    fn people_with_another_cut_off_or_a_sign_in_to_keep_get_their_own_job() {
        let keep = RemovalScope::Account { user_id: 1, keep_tags: vec!["aa".into()] };
        let jobs = people_per_job(vec![
            (100, account(1)),
            (101, account(2)),
            (100, keep),
            (100, account(3)),
            (100, account(1)),
            (100, RemovalScope::Everyone),
        ]);
        let named: Vec<_> = jobs
            .iter()
            .map(|job| (job.cutoff_at, job.accounts.clone(), job.keep_tags.len(), job.everyone))
            .collect();
        assert_eq!(
            named,
            [
                (100, vec![1], 1, false),
                (100, vec![], 0, true),
                (100, vec![1, 3], 0, false),
                (101, vec![2], 0, false),
            ]
        );
    }
}
