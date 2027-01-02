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
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use serde_json::{json, Value};
use wabidb::{
    domain::{Channel, ChannelKind},
    engine::wabi_store::WabiStore,
    projections::auth_revocations::Operation,
};

use crate::{
    api::{
        media_node_catalog::MediaNodeCatalog,
        media_permissions::{livekit_account_prefix, livekit_sign_in_tag},
    },
    instance_operations::InstanceOperations,
    jobs::{JobQueue, REMOVE_PARTICIPANTS, REMOVE_ROOM_PARTICIPANTS},
    media::{tenant_room_name, MediaRoom, MediaRoomRegistry, MediaRoomStatus},
    nodes::{NodeRegistry, NodeStatus},
    state::{AppState, RevocationStore},
};

/// What one job may name. The Media Node refuses a job that holds more
/// (MAX_REMOVAL_ROOMS, MAX_REMOVAL_TAGS and MAX_REMOVAL_IDENTITIES there).
const ROOMS_PER_JOB: usize = 64;
const NAMES_PER_JOB: usize = 8;
const DEVICES_PER_JOB: usize = 256;

/// How long a device is remembered after it was handed a join token. LiveKit hands
/// a connected device tokens of its own, so it can come back long after Wabi's
/// token has ended; a day covers all but the longest calls.
const DEVICE_KNOWN_SECONDS: i64 = 24 * 60 * 60;
/// At most this many, the oldest go first. One account cannot push the others out.
const DEVICES_KNOWN: usize = 4096;
const DEVICES_KNOWN_PER_ACCOUNT: usize = 64;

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
    /// The voice channel it belongs to; the node is not told.
    channel_id: String,
}

impl Room {
    fn of(room: &MediaRoom) -> Option<Self> {
        Some(Self {
            node_id: room.assigned_node_id.clone()?,
            tenant_namespace: room.tenant_namespace.clone(),
            room_id: room.room_id.clone(),
            external_room_name: room.external_room_name.clone(),
            channel_id: room.channel_id.clone(),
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

    fn is(&self, other: &Self) -> bool {
        self.node_id == other.node_id && self.room_id == other.room_id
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

impl People {
    /// Whether the job may name this device outright. The Media Node removes a
    /// device named in a job without asking when it joined.
    fn include(&self, identity: &str) -> bool {
        let of = |tag: &String| identity.contains(&format!(":signin:{tag}:"));
        if !self.keep_tags.is_empty()
            && (self.keep_tags.iter().any(of) || identity.contains(":signin:none:"))
        {
            return false; // the sign-in to keep, or one that cannot be told from it
        }
        self.everyone
            || self.tags.iter().any(of)
            || self.accounts.iter().any(|id| identity.starts_with(&livekit_account_prefix(*id)))
    }
}

/// A device this server handed a join token. The node looks for people in LiveKit's
/// list of a room, and a device whose connection just dropped is not on it. Named
/// in the job, it is kept out all the same.
#[derive(Clone, Debug)]
struct Device {
    identity: String,
    room: Room,
    handed_out_at: i64,
}

impl Device {
    /// `user:<id>:`, the account it belongs to.
    fn account(&self) -> &str {
        let end = self.identity.match_indices(':').nth(1).map_or(self.identity.len(), |(at, _)| at + 1);
        &self.identity[..end]
    }
}

fn devices() -> &'static Mutex<HashMap<String, VecDeque<Device>>> {
    static DEVICES: OnceLock<Mutex<HashMap<String, VecDeque<Device>>>> = OnceLock::new();
    DEVICES.get_or_init(Mutex::default)
}

/// Remember a device whose join token is about to be handed out. In memory only:
/// after a restart the node still finds devices by their account.
pub fn remember_device(data_dir: &str, identity: &str, room: &MediaRoom) {
    remember_device_at(data_dir, identity, room, chrono::Utc::now().timestamp());
}

/// [`remember_device`] with the time given, for tests.
#[doc(hidden)]
pub fn remember_device_at(data_dir: &str, identity: &str, room: &MediaRoom, now: i64) {
    let Some(room) = Room::of(room) else { return };
    let device = Device { identity: identity.to_owned(), room, handed_out_at: now };
    let mut all = devices().lock().expect("LiveKit devices");
    let known = all.entry(data_dir.to_owned()).or_default();
    known.retain(|old| {
        now - old.handed_out_at < DEVICE_KNOWN_SECONDS
            && !(old.identity == device.identity && old.room.is(&device.room))
    });
    let own = known.iter().filter(|old| old.account() == device.account()).count();
    if own >= DEVICES_KNOWN_PER_ACCOUNT {
        // Rather one of several in the same room: a room that was closed is named in a
        // job only because of the devices remembered for it.
        let of_account = |old: &&Device| old.account() == device.account();
        let spare = known.iter().position(|old| {
            of_account(&old) && known.iter().filter(of_account).filter(|other| other.room.is(&old.room)).count() > 1
        });
        if let Some(oldest) = spare.or_else(|| known.iter().position(|old| of_account(&old))) {
            known.remove(oldest);
        }
    }
    if known.len() >= DEVICES_KNOWN {
        known.pop_front();
    }
    known.push_back(device);
}

/// The devices still remembered, the newest first.
fn known_devices(data_dir: &str) -> Vec<Device> {
    let now = chrono::Utc::now().timestamp();
    let mut all = devices().lock().expect("LiveKit devices");
    let Some(known) = all.get_mut(data_dir) else { return Vec::new() };
    known.retain(|old| now - old.handed_out_at < DEVICE_KNOWN_SECONDS);
    known.iter().rev().cloned().collect()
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
    media_nodes: MediaNodeCatalog,
    operations: InstanceOperations,
    data_dir: String,
}

impl AppState {
    pub fn livekit_removals(&self) -> LivekitRemovals {
        LivekitRemovals {
            jobs: self.job_queue.clone(),
            rooms: self.media_registry.clone(),
            nodes: self.node_registry.clone(),
            media_nodes: self.media_nodes.clone(),
            operations: self.instance_operations.clone(),
            data_dir: self.config.data_dir.clone(),
        }
    }
}

/// Queue the removal of one account from one voice room, after a kick. Returns at
/// once, like [`LivekitRemovals::signed_out`]. Call it while the channel's
/// publication gate is held: a join token is admitted under the same gate.
///
/// A kick is not a ban. The person may join again through Wabi straight away, and
/// the Media Node then leaves them alone.
pub fn kicked(state: &Arc<AppState>, user_id: i64, channel_id: &str) {
    let cutoff_at_ms = chrono::Utc::now().timestamp_millis();
    let (removals, channel_id) = (state.livekit_removals(), channel_id.to_owned());
    state.instance_operations.spawn(async move {
        removals.queue_for_channels("kick", user_id, Some(&[channel_id]), cutoff_at_ms).await;
    });
}

/// How often the removal of a timed-out person is asked for again. The Media
/// Node watches for a kicked person for one hour, and LiveKit hands a connected
/// device fresh tokens, so an altered app could wait that hour out.
const TIMEOUT_REPEAT: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Queue the removal of one account from every LiveKit room of this server: it
/// is timed out. Only voice rooms have LiveKit rooms, so no private call is
/// meant. `cutoff_at_ms` is a time at which the person certainly could not join.
pub async fn timed_out(state: &Arc<AppState>, user_id: i64, cutoff_at_ms: i64) {
    state.livekit_removals().queue_for_channels("kick", user_id, None, cutoff_at_ms).await;
}

/// Ask again for everybody who is timed out now.
pub async fn repeat_for_timed_out(state: &Arc<AppState>) {
    let Some(blacklist) = state.get_blacklist().await else { return };
    for user_id in blacklist.timed_out_users().await {
        // The time first: whoever joins after the timeout ended is later than it.
        let cutoff_at_ms = chrono::Utc::now().timestamp_millis();
        if matches!(crate::channel_access::community_timeout(state, user_id).await, Ok(Some(_))) {
            timed_out(state, user_id, cutoff_at_ms).await;
        }
    }
}

/// Runs [`repeat_for_timed_out`] at the start of the server and then every half hour.
pub fn spawn_timeout_repeat_loop(state: &Arc<AppState>) -> tokio::task::JoinHandle<()> {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(TIMEOUT_REPEAT);
        loop {
            interval.tick().await;
            let Some(state) = state.upgrade() else { return };
            state.instance_operations.clone().run(repeat_for_timed_out(&state)).await;
        }
    })
}

/// Queue the removal of one account from a voice room and the rooms under it, after
/// a channel ban was saved. Nothing is queued for any other kind of channel: only
/// voice rooms get LiveKit tokens. Returns at once, like [`kicked`].
pub fn channel_banned(state: &Arc<AppState>, user_id: i64, channel_id: &str) {
    let cutoff_at_ms = chrono::Utc::now().timestamp_millis();
    let (state, channel_id) = (state.clone(), channel_id.to_owned());
    state.instance_operations.clone().spawn(async move {
        let channels = match state.wdb.list_channels(None).await {
            Ok(all) => voice_rooms_under(&all, &channel_id),
            Err(error) => {
                tracing::warn!(
                    "the rooms under a banned voice room could not be read; no LiveKit removal was \
                     queued for them, and {MAY_STILL_BE_IN_CALL}: {error}"
                );
                vec![channel_id]
            }
        };
        state.livekit_removals().queue_for_channels("ban", user_id, Some(&channels), cutoff_at_ms).await;
    });
}

/// Tell the Media Node that a channel ban was lifted, for every room where no other
/// ban still holds. Returns at once, like [`kicked`].
pub fn channel_ban_lifted(state: &Arc<AppState>, user_id: i64, channel_id: &str) {
    let lifted_at_ms = chrono::Utc::now().timestamp_millis();
    let (state, channel_id) = (state.clone(), channel_id.to_owned());
    state.instance_operations.clone().spawn(async move {
        let mut released = Vec::new();
        // Whatever cannot be read counts as still banned.
        match state.wdb.list_channels(None).await {
            Ok(all) => {
                for channel in voice_rooms_under(&all, &channel_id) {
                    if !still_banned(&state, &all, user_id, &channel).await {
                        released.push(channel);
                    }
                }
            }
            Err(error) => tracing::warn!(
                "a channel ban was lifted, but the rooms could not be read; the Media Node may keep \
                 removing the person from LiveKit rooms for an hour or longer: {error}"
            ),
        }
        if !released.is_empty() {
            state.livekit_removals().queue_for_channels("release", user_id, Some(&released), lifted_at_ms).await;
        }
    });
}

/// A voice room and every voice room under it, as a ban covers them
/// (`channel_access::channel_role_allows`). Empty when it is no voice room.
fn voice_rooms_under(all: &[Channel], channel_id: &str) -> Vec<String> {
    let voice = |channel: &&Channel| channel.channel_kind == ChannelKind::Voice;
    let mut found: Vec<String> = all
        .iter()
        .filter(voice)
        .filter(|channel| channel.channel_id == channel_id)
        .map(|channel| channel.channel_id.clone())
        .collect();
    let mut next = 0;
    while let Some(parent) = found.get(next).cloned() {
        for child in all.iter().filter(voice) {
            if child.parent_id.as_deref() == Some(&parent) && !found.contains(&child.channel_id) {
                found.push(child.channel_id.clone());
            }
        }
        next += 1;
    }
    found
}

/// Whether a ban in this room, or in a voice room above it, still holds.
async fn still_banned(state: &AppState, all: &[Channel], user_id: i64, channel_id: &str) -> bool {
    let Some(blacklist) = state.get_blacklist().await else { return true };
    let voice = |id: &str| {
        all.iter().find(|channel| channel.channel_id == id && channel.channel_kind == ChannelKind::Voice)
    };
    let mut seen = HashSet::new();
    let mut current = voice(channel_id);
    while let Some(channel) = current.filter(|channel| seen.insert(channel.channel_id.clone())) {
        if blacklist.is_channel_banned(&channel.channel_id, user_id).await.is_some() {
            return true;
        }
        current = channel.parent_id.as_deref().and_then(voice);
    }
    false
}

impl LivekitRemovals {
    /// The jobs of a kick, a channel ban or a lifted one (`mode`); `None` for
    /// every room.
    async fn queue_for_channels(&self, mode: &str, user_id: i64, channels: Option<&[String]>, cutoff_at_ms: i64) {
        let meant = |channel: &String| channels.is_none_or(|channels| channels.contains(channel));
        let account = livekit_account_prefix(user_id);
        let mut devices = known_devices(&self.data_dir);
        devices.retain(|device| device.account() == account && meant(&device.room.channel_id));
        let mut rooms = self.open_rooms().await;
        rooms.retain(|room| meant(&room.channel_id));
        let (reachable, lost) = self.reachable(with_known_rooms(rooms, &devices.iter().collect::<Vec<_>>())).await;
        let release = mode == "release";
        if release {
            let released = reachable.values().flatten().map(|room| room.room_id.clone()).collect();
            self.jobs.release_room_bans(&account, &released, cutoff_at_ms).await;
            devices.clear(); // a lifted ban is about the account, and names no device
        } else {
            warn_about(lost);
        }
        let mut payloads = Vec::new();
        for (node_id, rooms) in reachable {
            for rooms in rooms.chunks(ROOMS_PER_JOB) {
                let mut identities = named_in(&devices.iter().collect::<Vec<_>>(), rooms);
                identities.truncate(DEVICES_PER_JOB);
                // As `validate_room_removal_payload` in scripts/wabi-media-node.py reads it.
                payloads.push(json!({
                    "operation": REMOVE_ROOM_PARTICIPANTS,
                    "assignedNodeId": node_id,
                    "mode": mode,
                    "cutoffAtMs": cutoff_at_ms,
                    "rooms": rooms.iter().map(Room::payload).collect::<Vec<_>>(),
                    "accountPrefix": account,
                    "identities": identities,
                }));
            }
        }
        self.submit(payloads).await;
    }

    /// Queue what a stored sign-out asks for; most credential changes ask nothing.
    /// Call it while the credential write guard is held: a join token is admitted
    /// under the read guard, so its time is then clearly before or after this one.
    pub fn credentials_changed(&self, operation: &Operation) {
        if let Some(scope) = scope_for(operation) {
            let now = chrono::Utc::now().timestamp();
            // With sign-ins ended up to a time, whoever came into a call after it stays there.
            let cutoff_at = match operation {
                Operation::GlobalFloor { epoch } => now.min(i64::try_from(*epoch).unwrap_or(i64::MAX)),
                _ => now,
            };
            self.signed_out(scope, cutoff_at);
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

    /// Queue the removal of a guest whose account is deleted. A guest account ends with
    /// its last connection to Wabi, but its LiveKit call can go on, and closing guest
    /// access later no longer finds the account.
    pub fn guest_deleted(&self, user_id: i64) {
        self.signed_out(RemovalScope::Account { user_id, keep_tags: vec![] }, chrono::Utc::now().timestamp());
    }

    async fn queue(&self, people: Vec<People>) {
        let devices = known_devices(&self.data_dir);
        let open = self.open_rooms().await;
        let mut payloads = Vec::new();
        let mut lost = 0;
        for people in &people {
            let theirs: Vec<&Device> = devices
                .iter()
                .filter(|device| people.include(&device.identity) && device.handed_out_at <= people.cutoff_at)
                .collect();
            let (reachable, unreachable) = self.reachable(with_known_rooms(open.clone(), &theirs)).await;
            lost = lost.max(unreachable);
            for (node_id, rooms) in reachable {
                for rooms in rooms.chunks(ROOMS_PER_JOB) {
                    payloads.push(sign_out_payload(&node_id, rooms, people, &named_in(&theirs, rooms)));
                }
            }
        }
        warn_about(lost);
        self.submit(payloads).await;
    }

    /// This server's open rooms that have a node, the newest first.
    async fn open_rooms(&self) -> Vec<Room> {
        let mut open = self.rooms.list_rooms().await;
        open.retain(|room| matches!(room.status, MediaRoomStatus::Assigned | MediaRoomStatus::Active));
        open.sort_by(|a, b| b.assigned_at.cmp(&a.assigned_at).then_with(|| a.room_id.cmp(&b.room_id)));
        open.iter().filter_map(Room::of).collect()
    }

    /// Group LiveKit rooms by node. The number says how many no job can reach.
    async fn reachable(&self, rooms: Vec<Room>) -> (BTreeMap<String, Vec<Room>>, usize) {
        let nodes = self.nodes.list_nodes().await;
        let mut by_node: BTreeMap<String, Vec<Room>> = BTreeMap::new();
        let mut lost = 0;
        for room in rooms {
            let status = nodes.iter().find(|node| node.node_id == room.node_id).map(|node| &node.status);
            let provider = self.media_nodes.get(&room.node_id).await.map(|record| record.advertisement.provider);
            match (status, provider.as_deref()) {
                // Revoking a node also forgets what kind of node it was, and so does
                // a damaged media_nodes.json. It may have been a LiveKit node.
                (_, None) | (Some(NodeStatus::Revoked) | None, Some("livekit")) => lost += 1,
                (Some(_), Some("livekit")) if room.acceptable() => {
                    by_node.entry(room.node_id.clone()).or_default().push(room);
                }
                (Some(_), Some("livekit")) => lost += 1,
                _ => {}
            }
        }
        (by_node, lost)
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

/// A room that was closed, or moved to another node, may still hold a call. Nobody
/// can join it through Wabi any more, so it is named only for those known to be there.
fn with_known_rooms(mut rooms: Vec<Room>, devices: &[&Device]) -> Vec<Room> {
    for device in devices {
        if !rooms.iter().any(|room| room.is(&device.room)) {
            rooms.push(device.room.clone());
        }
    }
    rooms
}

fn warn_about(unreachable_rooms: usize) {
    if unreachable_rooms > 0 {
        tracing::warn!(
            "{unreachable_rooms} media room(s) are on a Media Node that was revoked or is not known, or \
             have an old name that the node refuses; no LiveKit removal could be queued for them, and \
             {MAY_STILL_BE_IN_CALL}"
        );
    }
}

/// The devices to name in a job about these rooms, each once and the newest first.
/// Those that do not fit are still found by their account or their sign-in.
fn named_in<'a>(devices: &[&'a Device], rooms: &[Room]) -> Vec<&'a str> {
    let mut named: Vec<&str> = Vec::new();
    for device in devices {
        if !named.contains(&device.identity.as_str()) && rooms.iter().any(|room| room.is(&device.room)) {
            named.push(&device.identity);
        }
    }
    named
}

/// The job as `validate_removal_payload` in scripts/wabi-media-node.py reads it.
/// The node refuses a field it does not know.
fn sign_out_payload(node_id: &str, rooms: &[Room], people: &People, devices: &[&str]) -> Value {
    // Servers before this one signed the bare account name. With a sign-in to
    // keep, it may be that one's own device, and a name in a job always counts.
    let mut identities: Vec<String> = if people.keep_tags.is_empty() {
        people.accounts.iter().map(|id| format!("user:{id}")).collect()
    } else {
        Vec::new()
    };
    identities.extend(devices.iter().map(|identity| identity.to_string()));
    identities.truncate(DEVICES_PER_JOB);
    json!({
        "operation": REMOVE_PARTICIPANTS,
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
    fn one_account_cannot_push_other_devices_out_of_memory() {
        let dir = "one_account_cannot_push_other_devices_out_of_memory";
        let room = MediaRoom {
            room_id: "room-1".into(),
            channel_id: "c".into(),
            tenant_namespace: "t".into(),
            external_room_name: "wabi-t-room-1".into(),
            created_at: chrono::Utc::now(),
            assigned_node_id: Some("n".into()),
            assigned_at: None,
            status: MediaRoomStatus::Active,
            sfu_endpoint: None,
            max_participants: 1,
            current_participants: 0,
        };
        let now = chrono::Utc::now().timestamp();
        remember_device_at(dir, "user:4:signin:none:device:a", &room, now);
        for number in 0..5000 {
            remember_device_at(dir, &format!("user:42:signin:none:device:{number}"), &room, now);
        }
        let known = known_devices(dir);
        assert_eq!(known.len(), 1 + DEVICES_KNOWN_PER_ACCOUNT);
        assert_eq!(known[0].identity, "user:42:signin:none:device:4999");
        assert_eq!(known.last().unwrap().identity, "user:4:signin:none:device:a");
        // The same device again takes no second place.
        remember_device_at(dir, "user:4:signin:none:device:a", &room, now);
        assert_eq!(known_devices(dir).len(), known.len());
        for account in 100..5000 {
            remember_device_at(dir, &format!("user:{account}:signin:none:device:a"), &room, now);
        }
        assert_eq!(known_devices(dir).len(), DEVICES_KNOWN);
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
