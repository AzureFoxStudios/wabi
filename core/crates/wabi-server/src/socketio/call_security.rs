// Calling security layer — 2026-08-25 calling overhaul, Phase 1.
//
// SEC-1: `join-wabidb-call` room joins are authorized against server-side
// truth (voice roster / group session / DM key self-membership); guests are
// rejected from media rooms. `wabidb-media` envelopes carry a server-attested
// userId (the client field is never trusted) and are rate-limited per socket.
//
// SEC-3: WebRTC/SDP signaling between two sockets requires a call
// relationship — shared voice channel, shared group call session, or an
// active DM call link created by call-initiate/answer.

// NOTE: this file is include!d into the FLAT socketio_impl module together
// with shared.rs & friends — HashMap/HashSet/Value/etc. from their imports
// are already in scope here. The std sync/time primitives below are fully
// qualified because `RwLock` in that namespace is tokio's, and Instant /
// OnceLock may already be imported by sibling files.

// ---------------------------------------------------------------------------
// Media rate limiting (per socket)
// ---------------------------------------------------------------------------

/// Sustained + burst envelope budget for `wabidb-media` relays. Audio is
/// ~50 pps per relay; chunked video adds a few hundred envelopes more. A
/// client in five concurrent calls stays comfortably under the sustained
/// rate, while a flood is dropped within one burst window.
const MEDIA_MSG_REFILL_PER_SEC: f64 = 800.0;
const MEDIA_MSG_BURST: f64 = 1_600.0;
/// Byte budget: base64 opus (~4KB) and video chunks (~16-64KB) per envelope.
const MEDIA_BYTES_REFILL_PER_SEC: f64 = 16_000_000.0;
const MEDIA_BYTES_BURST: f64 = 32_000_000.0;

struct MediaBudget {
    msgs: f64,
    bytes: f64,
    last: std::time::Instant,
}

fn media_budgets() -> &'static std::sync::RwLock<HashMap<String, MediaBudget>> {
    static BUDGETS: std::sync::OnceLock<std::sync::RwLock<HashMap<String, MediaBudget>>> =
        std::sync::OnceLock::new();
    BUDGETS.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

/// Token-bucket gate for one `wabidb-media` envelope. Returns false when the
/// sender is flooding and the envelope must be dropped.
pub fn media_rate_allow(socket_id: &str, payload_bytes: usize) -> bool {
    let now = std::time::Instant::now();
    let mut budgets = media_budgets().write().expect("media budget lock");
    let budget = budgets.entry(socket_id.to_string()).or_insert(MediaBudget {
        msgs: MEDIA_MSG_BURST,
        bytes: MEDIA_BYTES_BURST,
        last: now,
    });
    let elapsed = now.duration_since(budget.last).as_secs_f64().max(0.0);
    budget.last = now;
    budget.msgs = (budget.msgs + elapsed * MEDIA_MSG_REFILL_PER_SEC).min(MEDIA_MSG_BURST);
    budget.bytes = (budget.bytes + elapsed * MEDIA_BYTES_REFILL_PER_SEC).min(MEDIA_BYTES_BURST);

    budget.msgs -= 1.0;
    budget.bytes -= payload_bytes as f64;
    budget.msgs >= 0.0 && budget.bytes >= 0.0
}

/// Drop the per-socket budget on disconnect so the map does not grow without
/// bound. Called from the socket disconnect cleanup.
pub fn media_rate_forget(socket_id: &str) {
    media_budgets()
        .write()
        .expect("media budget lock")
        .remove(socket_id);
}

// ---------------------------------------------------------------------------
// WabiDB media header replay (2026-09-03 round 6 — late-joiner no-audio fix)
// ---------------------------------------------------------------------------

/// A voice begins with two Ogg pages that are no sound, its head and its
/// tags (`header_place`). The decoder of older apps CANNOT initialize from
/// mid-stream pages — a socket that joins the media room after the sender
/// started (late join, or its own reconnect: socket.io rooms do not survive
/// reconnects) never sees them and stays deaf with a `decoderBuffer is
/// undefined` error per frame. Cache these two envelopes per (session,
/// sender) and replay them on `join-wabidb-call`.
///
/// No skip-self on replay: envelopes carry the ORIGINAL sender's socket id,
/// and same-account multi-device sessions (2026-08-26 fix) legitimately need
/// their own account's headers from the other device. A stale own-stream
/// decoder that never receives live pages is harmless and short-lived.
const HEADER_CACHE_MAX_SESSIONS: usize = 128;
const HEADER_CACHE_PER_SENDER: usize = 2;
const HEADER_CACHE_MAX_STREAMS: usize = 512;

type HeaderCache = HashMap<String, HashMap<String, Vec<Value>>>;

fn wabidb_header_cache() -> &'static std::sync::RwLock<HeaderCache> {
    static CACHE: std::sync::OnceLock<std::sync::RwLock<HeaderCache>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

/// "OggS", as a payload begins with it in base64.
const OGG_PAGE: &str = "T2dnUw";
/// In base64. The two pages of a header have 64 and 72 signs.
const HEADER_PAGE_MAX: usize = 256;

/// Which piece of a voice's header this is: 0 its head, 1 its tags. `None` is
/// sound, which is not kept for anybody.
///
/// It goes by what is in the piece, not by its place. In Safari's engine (an
/// iPhone, the Linux app) older apps let some sound out before the header. Its
/// pages then have numbers that belong to sound, decoders go by these alone,
/// and whoever heard such a voice from its beginning heard nothing. So both get
/// their right numbers here, and older apps hear each other. A piece nobody can
/// look into goes by its place.
fn header_place(envelope: &mut Value) -> Option<u64> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let seq = envelope.get("seq").and_then(Value::as_u64)?;
    let payload = envelope.get("payload").and_then(Value::as_str).unwrap_or_default();
    if !payload.starts_with(OGG_PAGE) {
        return (seq <= 1).then_some(seq);
    }
    if payload.len() > HEADER_PAGE_MAX {
        return None;
    }
    let mut page = STANDARD.decode(payload).ok()?;
    let inside = 27 + usize::from(*page.get(26)?);
    let place: u32 = match page.get(inside..inside + 8)? {
        b"OpusHead" => 0,
        b"OpusTags" => 1,
        _ => return None,
    };
    if page[18..22] != place.to_le_bytes() {
        page[6..14].fill(0); // its time: before all sound
        page[18..22].copy_from_slice(&place.to_le_bytes());
        page[22..26].fill(0);
        let checksum = ogg_checksum(&page);
        page[22..26].copy_from_slice(&checksum.to_le_bytes());
        envelope["payload"] = json!(STANDARD.encode(page));
    }
    Some(u64::from(place))
}

/// Over the whole page, with zeros where the sum itself belongs.
fn ogg_checksum(page: &[u8]) -> u32 {
    page.iter().fold(0, |sum: u32, byte| {
        (0..8).fold(sum ^ (u32::from(*byte) << 24), |sum, _| {
            if sum >> 31 == 1 { (sum << 1) ^ 0x04c1_1db7 } else { sum << 1 }
        })
    })
}

/// Cache one relayed audio envelope when it is a header envelope. `seq` is its
/// `header_place`, and the one it gets with whoever comes later: an app takes
/// pieces 0 and 1 for the header. A new head (encoder restart) replaces the
/// sender's previous entry.
///
/// `sender` must be the STREAM-QUALIFIED key (`"{user_id}:mic"` or
/// `"{user_id}:screen"`): one sender can run two independent opus streams
/// (mic + screen-share audio, 2026-09-04), and a shared key would let the
/// second stream's seq-0/1 headers evict the first stream's — late joiners
/// would go deaf on the mic the moment a share with audio started.
pub fn wabidb_header_cache_remember(session_id: &str, sender: &str, seq: u64, envelope: &Value) {
    if seq > 1 {
        return;
    }
    let mut cache = wabidb_header_cache().write().expect("header cache lock");
    if cache.len() >= HEADER_CACHE_MAX_SESSIONS && !cache.contains_key(session_id) {
        // Safety valve only (128 sessions ≈ far beyond current scale): drop
        // an arbitrary session to keep the map bounded.
        if let Some(victim) = cache.keys().next().cloned() {
            cache.remove(&victim);
        }
    }
    let senders = cache.entry(session_id.to_string()).or_default();
    if senders.len() >= HEADER_CACHE_MAX_STREAMS && !senders.contains_key(sender) {
        if let Some(victim) = senders.keys().next().cloned() {
            senders.remove(&victim);
        }
    }
    let entry = senders.entry(sender.to_string()).or_default();
    if seq == 0 {
        entry.clear();
    }
    if entry.len() < HEADER_CACHE_PER_SENDER {
        let mut kept = envelope.clone();
        kept["seq"] = json!(seq);
        entry.push(kept);
    }
}

/// Headers belong to a connection, not an account. A disconnected device's
/// headers must not create ghost decoders in every subsequent late joiner.
pub fn wabidb_header_cache_forget_socket(socket_id: &str) {
    let mut cache = wabidb_header_cache().write().expect("header cache lock");
    cache.retain(|_, senders| {
        senders.retain(|_, envelopes| {
            !envelopes.iter().any(|e| {
                e.get("senderSocket").and_then(Value::as_str) == Some(socket_id)
            })
        });
        !senders.is_empty()
    });
}

/// Snapshot every cached header envelope for a session, senders ordered by
/// first contribution (pure — unit-testable without sockets).
pub fn wabidb_header_cache_snapshot(session_id: &str) -> Vec<Value> {
    let cache = wabidb_header_cache().read().expect("header cache lock");
    let mut senders: Vec<(&String, &Vec<Value>)> = cache
        .get(session_id)
        .map(|m| m.iter().collect())
        .unwrap_or_default();
    senders.sort_by(|a, b| a.0.cmp(b.0));
    senders
        .into_iter()
        .flat_map(|(_, envelopes)| envelopes.iter())
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// Call recording presence (per socket)
// ---------------------------------------------------------------------------

/// The people told of a recording, by stable-id room, for each recorded channel
/// apart: who is in one of them learns nothing about another. A direct call has
/// no channel and is under `""`.
pub type RecordingTold = BTreeMap<String, BTreeSet<String>>;

/// One socket's active call recording, for transparency broadcasts. The
/// addressed channels are SERVER-derived (voice roster / group session) —
/// client-supplied channel claims are never trusted for addressing.
#[derive(Clone, Debug, PartialEq)]
pub struct RecordingPresenceEntry {
    pub stable_id: String,
    pub username: String,
    /// "direct" | "group" | "channel"
    pub scope: String,
    /// group: the session channel; channel: every occupied voice channel;
    /// direct: empty.
    pub channel_ids: Vec<String>,
    /// Who was told this recording started (in memory only), so a stop or scope
    /// change reaches everyone who saw the REC badge appear.
    pub told: RecordingTold,
    /// The page's own name for this recording, so that it can take it up again
    /// over a new connection. Empty from an older page.
    pub recording_id: String,
    /// direct: the other person of the call. An older page doesn't say.
    pub peer: Option<String>,
}

/// How long a recording stays announced after its recorder's connection is lost
/// (`presence.rs`). The page goes on recording for a minute and then pauses
/// (`SIGN_LASTS_MS` in callRecorder.ts). This is longer on purpose: the page may
/// notice the loss up to one ping timeout after the server.
pub fn recording_sign_outlives_connection() -> std::time::Duration {
    std::time::Duration::from_millis(RECORDING_SIGN_OUTLIVES_CONNECTION_MS.load(std::sync::atomic::Ordering::Relaxed))
}

/// Only a test changes it, so that it need not wait for a minute and a half.
pub static RECORDING_SIGN_OUTLIVES_CONNECTION_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(90_000);

fn recording_presence_map() -> &'static std::sync::RwLock<HashMap<String, RecordingPresenceEntry>> {
    static MAP: std::sync::OnceLock<std::sync::RwLock<HashMap<String, RecordingPresenceEntry>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

/// Only for tests, where many servers share one process.
pub fn recording_presence_forget_all() {
    recording_presence_map().write().expect("recording presence lock").clear();
    recordings_stopped().lock().expect("stopped recordings lock").clear();
}

/// The recordings that were stopped lately, by person and the page's name for it.
fn recordings_stopped() -> &'static std::sync::Mutex<VecDeque<(String, String)>> {
    static STOPPED: std::sync::Mutex<VecDeque<(String, String)>> = std::sync::Mutex::new(VecDeque::new());
    &STOPPED
}

/// A recording that was stopped never begins again: a start that arrives after its
/// own stop would put up a sign that nobody takes down.
pub fn recording_is_over(stable_id: &str, recording_id: &str) -> bool {
    recordings_stopped().lock().expect("stopped recordings lock").iter().any(|(person, id)| person == stable_id && id == recording_id)
}

pub fn recording_over(stable_id: &str, recording_id: &str) {
    if recording_id.is_empty() || recording_is_over(stable_id, recording_id) { return; }
    let mut stopped = recordings_stopped().lock().expect("stopped recordings lock");
    if stopped.len() >= 1000 { stopped.pop_front(); }
    stopped.push_back((stable_id.to_string(), recording_id.to_string()));
}

/// Say to `person` how it is at this moment: whether the recorder of `entry`
/// records `channel_id` with them told of it. `tell` runs under the lock, so a
/// later start or stop is said after it.
pub fn recording_presence_now(entry: &RecordingPresenceEntry, channel_id: &str, person: &str, tell: impl FnOnce(bool)) {
    let map = recording_presence_map().read().expect("recording presence lock");
    tell(map.values().any(|other| other.stable_id == entry.stable_id && other.scope == entry.scope
        && (entry.scope == "direct" || other.channel_ids.iter().any(|id| id == channel_id))
        && (person == entry.stable_id || other.told.get(channel_id).is_some_and(|people| people.contains(person)))));
}

/// Remember/replace a socket's active recording. Returns the previous entry
/// when one existed so the caller can broadcast its deactivation first.
pub fn recording_presence_upsert(
    socket_id: &str,
    entry: RecordingPresenceEntry,
) -> Option<RecordingPresenceEntry> {
    recording_presence_map()
        .write()
        .expect("recording presence lock")
        .insert(socket_id.to_string(), entry)
}

/// Keep `told` among the people a socket's recording must tell when it stops (a
/// re-announcement of the same recording must not forget the people told
/// earlier). Gives back what belongs to channels it is not in any more.
pub fn recording_presence_keep_told(socket_id: &str, told: RecordingTold) -> RecordingTold {
    let mut map = recording_presence_map().write().expect("recording presence lock");
    let Some(entry) = map.get_mut(socket_id) else { return told; };
    let mut gone = RecordingTold::new();
    for (channel, people) in told {
        let here = if entry.scope == "direct" { channel.is_empty() } else { entry.channel_ids.contains(&channel) };
        if here { &mut entry.told } else { &mut gone }.entry(channel).or_default().extend(people);
    }
    gone
}

/// Whether this person records the same call on another device as well, and who
/// was told of that: for them the sign stays when one of the two stops.
pub fn recording_presence_elsewhere(entry: &RecordingPresenceEntry, channel_id: &str) -> Option<BTreeSet<String>> {
    let map = recording_presence_map().read().expect("recording presence lock");
    let mut others = map.values()
        .filter(|other| other.stable_id == entry.stable_id && other.scope == entry.scope
            && (entry.scope == "direct" || other.channel_ids.iter().any(|id| id == channel_id)))
        .map(|other| other.told.get(channel_id).cloned().unwrap_or_default())
        .peekable();
    others.peek()?;
    Some(others.flatten().collect())
}

/// The recording a socket has announced.
pub fn recording_presence_get(socket_id: &str) -> Option<RecordingPresenceEntry> {
    recording_presence_map().read().expect("recording presence lock").get(socket_id).cloned()
}

/// Take out the same recording as announced over an earlier connection of this
/// person, which is gone.
pub fn recording_presence_take_over(socket_id: &str, stable_id: &str, recording_id: &str) -> Option<RecordingPresenceEntry> {
    if recording_id.is_empty() { return None; }
    let mut map = recording_presence_map().write().expect("recording presence lock");
    let earlier = map.iter()
        .find(|(socket, entry)| *socket != socket_id && entry.stable_id == stable_id && entry.recording_id == recording_id)
        .map(|(socket, _)| socket.clone())?;
    map.remove(&earlier)
}

/// Tell somebody who comes in as `stable_id` of the recordings running in
/// `channel_id`, each named for that room only. Their stop will tell them too.
pub fn recording_presence_enter(channel_id: &str, stable_id: &str, mut tell: impl FnMut(&RecordingPresenceEntry)) {
    let mut map = recording_presence_map().write().expect("recording presence lock");
    for entry in map.values_mut().filter(|entry| entry.channel_ids.iter().any(|id| id == channel_id)) {
        entry.told.entry(channel_id.to_string()).or_default().insert(stable_id.to_string());
        tell(entry);
    }
}

/// Name everybody who records `channel_id` now. `tell` runs under the lock, so the
/// word of a later start comes after it.
pub fn recording_presence_recorders(channel_id: &str, tell: impl FnOnce(Vec<&str>)) {
    let map = recording_presence_map().read().expect("recording presence lock");
    tell(map.values().filter(|entry| entry.channel_ids.iter().any(|id| id == channel_id)).map(|entry| entry.stable_id.as_str()).collect());
}

/// Forget a socket's recording (explicit stop or disconnect). Returns the
/// entry so the caller can broadcast the deactivation.
pub fn recording_presence_remove(socket_id: &str) -> Option<RecordingPresenceEntry> {
    recording_presence_map()
        .write()
        .expect("recording presence lock")
        .remove(socket_id)
}

/// Forget the recording `recording_id` of a socket. One the page began meanwhile
/// stays: the word that an earlier one is over may come after it. An older page
/// names none and means the one there is.
pub fn recording_presence_stop(socket_id: &str, recording_id: &str) -> Option<RecordingPresenceEntry> {
    let mut map = recording_presence_map().write().expect("recording presence lock");
    let entry = map.get(socket_id)?;
    if !recording_id.is_empty() && !entry.recording_id.is_empty() && entry.recording_id != recording_id { return None; }
    map.remove(socket_id)
}

/// Tell a device that connects of the recordings of direct calls its person is in
/// and was told of. `tell` runs under the lock, so a stop at this moment comes
/// after it.
pub fn recording_presence_direct(stable_id: &str, tell: impl FnMut(&RecordingPresenceEntry)) {
    recording_presence_map().read().expect("recording presence lock").values()
        .filter(|entry| entry.scope == "direct" && dm_link_exists(&entry.stable_id, stable_id)
            && entry.told.values().any(|people| people.contains(stable_id)))
        .for_each(tell);
}

/// One start or stop of a recording at a time for each socket, in the order they
/// came: a stop must not find nothing because its start is still looking up the
/// rooms. Sockets that share a turn only wait for each other.
pub async fn recording_turn(socket_id: &str) -> tokio::sync::MutexGuard<'static, ()> {
    static TURNS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
    let place = socket_id.bytes().fold(0usize, |sum, byte| sum.wrapping_mul(31).wrapping_add(byte as usize));
    TURNS[place % TURNS.len()].lock().await
}

/// Stop addressing `channel_id` in a socket's recording (its slot in that room
/// or group call is gone). Returns the entry narrowed to that channel
/// so the caller can broadcast its deactivation; forgets the recording when
/// no channel remains. A group recording is not a voice slot's to withdraw:
/// `group_too` is for somebody who is in neither any more.
pub fn recording_presence_drop_channel(socket_id: &str, channel_id: &str, group_too: bool) -> Option<RecordingPresenceEntry> {
    let mut map = recording_presence_map().write().expect("recording presence lock");
    let entry = map.get_mut(socket_id)?;
    if (entry.scope != "channel" && !group_too) || !entry.channel_ids.iter().any(|id| id == channel_id) {
        return None;
    }
    entry.channel_ids.retain(|id| id != channel_id);
    let told = entry.told.remove_entry(channel_id).into_iter().collect();
    let dropped = RecordingPresenceEntry { channel_ids: vec![channel_id.to_string()], told, ..entry.clone() };
    if entry.channel_ids.is_empty() {
        map.remove(socket_id);
    }
    Some(dropped)
}

/// Cheap recursive size estimate for a parsed JSON envelope — dominated by
/// the base64 payload strings, so string lengths carry the signal.
pub fn json_size_hint(value: &serde_json::Value) -> usize {
    use serde_json::Value;
    match value {
        Value::String(s) => s.len() + 16,
        Value::Array(items) => items.iter().map(json_size_hint).sum(),
        Value::Object(fields) => fields
            .iter()
            .map(|(k, v)| k.len() + 16 + json_size_hint(v))
            .sum(),
        Value::Number(_) | Value::Bool(_) => 16,
        Value::Null => 4,
    }
}

// ---------------------------------------------------------------------------
// DM call link registry (signaling consent for direct calls)
// ---------------------------------------------------------------------------

/// Sorted (stable_id, stable_id) pairs with an active DM call — created when
/// the callee answers, cleared by leave flows and disconnect cleanup. A ring
/// alone never creates one: see `dm_ring_*`.
fn dm_call_links() -> &'static std::sync::RwLock<HashSet<(String, String)>> {
    static LINKS: std::sync::OnceLock<std::sync::RwLock<HashSet<(String, String)>>> =
        std::sync::OnceLock::new();
    LINKS.get_or_init(|| std::sync::RwLock::new(HashSet::new()))
}

fn dm_link_key(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

pub fn dm_link_remember(a: &str, b: &str) {
    if a == b || a.is_empty() || b.is_empty() {
        return;
    }
    dm_call_links()
        .write()
        .expect("dm link lock")
        .insert(dm_link_key(a, b));
}

pub fn dm_link_forget(a: &str, b: &str) {
    dm_call_links()
        .write()
        .expect("dm link lock")
        .remove(&dm_link_key(a, b));
}

pub fn dm_link_exists(a: &str, b: &str) -> bool {
    dm_call_links()
        .read()
        .expect("dm link lock")
        .contains(&dm_link_key(a, b))
}

/// Accounts that are actually in a direct call with this account. A roster
/// departure must notify only these peers, never every active direct call.
pub fn dm_link_peers(stable_id: &str) -> Vec<String> {
    dm_call_links()
        .read()
        .expect("dm link lock")
        .iter()
        .filter_map(|(a, b)| {
            if a == stable_id { Some(b.clone()) }
            else if b == stable_id { Some(a.clone()) }
            else { None }
        })
        .collect()
}

/// Remove every link and ring mentioning `stable_id` (disconnect cleanup).
pub fn dm_link_clear_user(stable_id: &str) {
    // Hold the ring lock across both, so an answer cannot turn a ring into a
    // link between the two clears.
    let mut rings = dm_call_rings().write().expect("dm ring lock");
    dm_call_links()
        .write()
        .expect("dm link lock")
        .retain(|(a, b)| a != stable_id && b != stable_id);
    rings.retain(|(caller, callee), _| caller != stable_id && callee != stable_id);
}

/// A call that rings for somebody: since when, and what `call-incoming` said,
/// for a device of theirs that connects while it rings.
#[derive(Clone, Debug)]
pub struct OpenRing {
    since: std::time::Instant,
    call: Value,
    /// Their last device went away while it rang.
    left: bool,
}

/// The app rings no longer than this (INCOMING_RING_LIMIT_MS in callRinging.ts).
/// The caller gives up earlier; this is for a ring that nobody ended.
const RING_LIMIT: std::time::Duration = std::time::Duration::from_secs(45);

impl OpenRing {
    pub fn new(call: Value) -> Self {
        Self { since: std::time::Instant::now(), call, left: false }
    }

    fn call_at(&self, now: std::time::Instant) -> Option<&Value> {
        (now.duration_since(self.since) < RING_LIMIT).then_some(&self.call)
    }

    /// A decline names the ring it is for, since it can arrive after the next one began. An older app names none.
    fn is_meant_by(&self, decline: &Value) -> bool {
        decline.get("ringId").map_or(true, |id| self.call.get("ringId") == Some(id))
    }
}

impl GroupCallSession {
    /// The last device of somebody is gone. While it rings for them the invitation stays, because a
    /// phone that changes its connection is back in a moment: `init` tells it. True when it ends here.
    fn invited_left(&mut self, account: &str, now: std::time::Instant) -> bool {
        let Some(ring) = self.invited_participants.get_mut(account) else { return false };
        ring.left = true;
        ring.call_at(now).is_none() && self.invited_participants.remove(account).is_some()
    }

    /// Whoever did not come back while it rang is invited no more, and can be rung again.
    fn forget_who_left(&mut self, now: std::time::Instant) {
        self.invited_participants.retain(|_, ring| !ring.left || ring.call_at(now).is_some());
    }
}

/// Directional (caller, callee) pairs of a DM call that is still ringing.
/// A ring lets the callee answer or decline and the caller cancel; it is not
/// signalling consent. Only the callee's answer turns it into a call link.
fn dm_call_rings() -> &'static std::sync::RwLock<HashMap<(String, String), OpenRing>> {
    static RINGS: std::sync::OnceLock<std::sync::RwLock<HashMap<(String, String), OpenRing>>> =
        std::sync::OnceLock::new();
    RINGS.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

pub fn dm_ring_remember(caller: &str, callee: &str, call: Value) {
    if caller == callee || caller.is_empty() || callee.is_empty() {
        return;
    }
    dm_call_rings()
        .write()
        .expect("dm ring lock")
        .insert((caller.to_string(), callee.to_string()), OpenRing::new(call));
}

/// Forget the ring; true when `caller` was ringing `callee`.
pub fn dm_ring_forget(caller: &str, callee: &str) -> bool {
    dm_call_rings()
        .write()
        .expect("dm ring lock")
        .remove(&(caller.to_string(), callee.to_string()))
        .is_some()
}

/// The callee's decline: forget the ring it is meant for; true when it still rang.
fn dm_ring_decline(caller: &str, callee: &str, decline: &Value) -> bool {
    let mut rings = dm_call_rings().write().expect("dm ring lock");
    let pair = (caller.to_string(), callee.to_string());
    rings.get(&pair).is_some_and(|ring| ring.is_meant_by(decline)) && rings.remove(&pair).is_some()
}

/// The callee's answer: consume the ring and link the pair in one step, so a
/// cancel or decline racing it sees either the ring or the link, never
/// neither. True only for the one answer that consumed the ring. Lock order
/// is ring then link, as in `dm_link_clear_user`.
pub fn dm_ring_accept(caller: &str, callee: &str) -> bool {
    let mut rings = dm_call_rings().write().expect("dm ring lock");
    if rings.remove(&(caller.to_string(), callee.to_string())).is_none() {
        return false;
    }
    dm_call_links()
        .write()
        .expect("dm link lock")
        .insert(dm_link_key(caller, callee));
    true
}

pub fn dm_ring_exists(caller: &str, callee: &str) -> bool {
    dm_call_rings()
        .read()
        .expect("dm ring lock")
        .contains_key(&(caller.to_string(), callee.to_string()))
}

/// Accounts this account is ringing or being rung by, so a disconnect can
/// stop a ring the same way it ends a call.
pub fn dm_ring_peers(stable_id: &str) -> Vec<String> {
    dm_call_rings()
        .read()
        .expect("dm ring lock")
        .keys()
        .filter_map(|(caller, callee)| {
            if caller == stable_id { Some(callee.clone()) }
            else if callee == stable_id { Some(caller.clone()) }
            else { None }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// WabiDB media room authorization (pure — unit-testable without sockets)
// ---------------------------------------------------------------------------

/// A live roster is consent, not channel authorization. Check the persisted
/// resource before creating consent. Private text channels must never enter
/// the globally visible voice-roster API.
async fn require_call_channel(
    socket: &SocketRef, state: &SioState, channel_id: &str,
    kind: wabidb::domain::ChannelKind, error_event: &str, request_id: Option<&Value>,
) -> Option<SocketIdentity> {
    let identity = resolve_identity(socket, state).await;
    let allowed = if let Some(identity) = &identity {
        matches!(crate::channel_access::require_access(&state.app, identity.user_id, channel_id).await,
            Ok(channel) if channel.channel_kind == kind)
    } else { false };
    if !allowed {
        let _ = socket.emit(error_event, &json!({
            "channelId": channel_id, "targetUserId": channel_id,
            "error": "Call channel access denied", "message": "Call channel access denied",
            "code": "call_access_denied", "requestId": request_id,
        }));
        return None;
    }
    identity
}

/// Cancel a pending authorization lookup without serializing unrelated calls.
/// Primary and listener intents are independent (legacy clients send both).
#[derive(Clone, Default)]
struct VoiceAdmissionEpochs(Arc<std::sync::Mutex<(u64, HashMap<(String, bool), u64>)>>);

fn advance_voice_intent(socket: &SocketRef, channel: &str, listening: bool) -> u64 {
    let epochs = socket.extensions.get::<VoiceAdmissionEpochs>().expect("voice epochs installed at connect");
    let mut epochs = epochs.0.lock().expect("voice epoch lock");
    epochs.0 += 1;
    let epoch = epochs.0;
    // Invalid-channel floods must not allocate unbounded connection state.
    // Eviction cancels an old pending lookup; the global counter prevents ABA.
    if epochs.1.len() >= 256 {
        if let Some(key) = epochs.1.iter().min_by_key(|(_, epoch)| *epoch).map(|(key, _)| key.clone()) {
            epochs.1.remove(&key);
        }
    }
    epochs.1.insert((channel.to_string(), listening), epoch);
    epoch
}

fn voice_intent_current(socket: &SocketRef, channel: &str, listening: bool, epoch: u64) -> bool {
    socket.connected() && socket.extensions.get::<VoiceAdmissionEpochs>().is_some_and(|epochs|
        epochs.0.lock().expect("voice epoch lock").1.get(&(channel.to_string(), listening)) == Some(&epoch))
}

/// Departing one call must not erase headers owned by another active call.
pub fn wabidb_header_cache_forget_session_socket(session_id: &str, socket_id: &str) {
    let mut cache = wabidb_header_cache().write().expect("header cache lock");
    if let Some(senders) = cache.get_mut(session_id) {
        senders.retain(|_, envelopes| !envelopes.iter().any(|e|
            e.get("senderSocket").and_then(Value::as_str) == Some(socket_id)));
        if senders.is_empty() { cache.remove(session_id); }
    }
}

/// Authorize joining the `wabidb-call-{session}` relay room.
///
/// Session ids are the deterministic client-side keys (`channel:{id}` /
/// `dm:{user-a}:{user-b}`, sorted, normalized to `user-{n}`):
/// - channel sessions must match the roster channel AND have the joining
///   socket as a voice member (primary or listen-only) or group-call
///   participant;
/// - dm sessions name both participants in the key itself — the joining user
///   must be one of them;
/// - anything else (including guest identities) is rejected.
pub fn authorize_wabidb_session_join(
    my_stable_id: &str,
    my_socket_id: &str,
    session_id: &str,
    channel_id: Option<&str>,
    voice_channels: &HashMap<String, Vec<VoiceParticipant>>,
    group_sessions: &HashMap<String, GroupCallSession>,
) -> Result<(), &'static str> {
    // Guests resolve to their socket id as stable id; a bare socket id is
    // never a valid participant identity for media rooms. Guests have no
    // attested user id to stamp on envelopes, so reject them outright.
    if !my_stable_id.starts_with("user-") {
        return Err("authentication required");
    }

    if let Some(dm_key) = session_id.strip_prefix("dm:") {
        let mut parts = dm_key.split(':');
        let peer_a = parts.next().unwrap_or("");
        let peer_b = parts.next().unwrap_or("");
        if parts.next().is_some() || peer_a.is_empty() || peer_b.is_empty() {
            return Err("malformed dm session key");
        }
        if peer_a == my_stable_id || peer_b == my_stable_id {
            Ok(())
        } else {
            Err("not a participant of this call")
        }
    } else if let Some(channel_id) = channel_id.filter(|c| !c.is_empty()) {
        if session_id != format!("channel:{}", channel_id) {
            return Err("session key does not match channel");
        }
        let voice_member = voice_channels
            .get(channel_id)
            .map(|members| {
                members
                    .iter()
                    .any(|p| p.socket_id == my_socket_id && p.stable_id == my_stable_id)
            })
            .unwrap_or(false);
        if voice_member {
            return Ok(());
        }
        let group_member = group_sessions
            .get(channel_id)
            .map(|s| s.connected_participants.contains_socket(my_stable_id, my_socket_id))
            .unwrap_or(false);
        if group_member {
            return Ok(());
        }
        Err("not a member of this channel")
    } else {
        Err("unsupported wabidb session")
    }
}

/// Consent gate for peer signaling (`webrtc-*`, `call-answer-sdp`,
/// `call-ice-candidate`, channel-less `call-offer`). The sender and target
/// must share a call relationship: a voice channel, a group call session, or
/// an active DM call link. `target_id` may be a socket id or a stable id —
/// sockets join a room named after their stable id, so both forms address.
pub fn signaling_consent_allowed(
    my_stable_id: &str,
    my_socket_id: &str,
    target_id: &str,
    voice_channels: &HashMap<String, Vec<VoiceParticipant>>,
    group_sessions: &HashMap<String, GroupCallSession>,
    target_stable_id: Option<&str>,
) -> bool {
    if target_id.is_empty() {
        return false;
    }
    // Shared voice channel (either id form for both sides).
    let sender_matches = |p: &VoiceParticipant| {
        p.socket_id == my_socket_id && p.stable_id == my_stable_id
    };
    let target_matches = |p: &VoiceParticipant| {
        // An explicitly addressed device must itself have joined.
        if target_stable_id.is_some() { p.socket_id == target_id }
        else { p.socket_id == target_id || p.stable_id == target_id }
    };
    if voice_channels
        .values()
        .any(|members| members.iter().any(sender_matches) && members.iter().any(target_matches))
    {
        return true;
    }
    // Shared group call session.
    let target_forms: Vec<&str> = match target_stable_id {
        Some(t) => vec![target_id, t],
        None => vec![target_id],
    };
    if group_sessions.values().any(|s| {
        s.connected_participants.contains_socket(my_stable_id, my_socket_id)
            && match target_stable_id {
                Some(account) => s.connected_participants.contains_socket(account, target_id),
                None => s.connected_participants.contains(target_id),
            }
    }) {
        return true;
    }
    // Active DM call link.
    target_forms
        .iter()
        .any(|t| *t != my_stable_id && dm_link_exists(my_stable_id, t))
}

#[cfg(test)]
mod call_security_tests {
    use super::*;

    fn isolated_header_cache() -> std::sync::MutexGuard<'static, ()> {
        // Unique session ids alone cannot isolate a bounded global cache: the
        // capacity test evicts sessions that another test is still asserting.
        // Hold this test-only lock for each complete cache scenario, and reset
        // its fixture so the capacity test cannot affect a later test either.
        static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let guard = TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        wabidb_header_cache().write().expect("header cache lock").clear();
        guard
    }

    fn participant(socket_id: &str, stable_id: &str) -> VoiceParticipant {
        VoiceParticipant {
            socket_id: socket_id.to_string(),
            stable_id: stable_id.to_string(),
            username: "u".to_string(),
            color: "#fff".to_string(),
            is_muted: false,
            is_deafened: false,
            transmit_mode: "primary".to_string(),
            is_listening_only: false,
            profile_picture: None,
            lock: Value::Null,
        }
    }

    fn empty_group(channel_id: &str) -> GroupCallSession {
        GroupCallSession {
            channel_id: channel_id.to_string(),
            channel_name: String::new(),
            initiator_stable_id: String::new(),
            is_video_call: false,
            has_ever_established: false,
            last_invite_sender_id: String::new(),
            invited_participants: HashMap::new(),
            connected_participants: GroupCallParticipants::default(),
        }
    }

    #[test]
    fn channel_join_requires_matching_key_and_roster_membership() {
        let mut voice = HashMap::new();
        voice.insert(
            "ch-1".to_string(),
            vec![participant("sock-a", "user-1"), participant("sock-b", "user-2")],
        );
        // Roster member with the correct deterministic key.
        assert!(authorize_wabidb_session_join(
            "user-1", "sock-a", "channel:ch-1", Some("ch-1"), &voice, &HashMap::new()
        )
        .is_ok());
        // Roster member but a session key for a DIFFERENT channel.
        assert_eq!(
            authorize_wabidb_session_join(
                "user-1", "sock-a", "channel:ch-2", Some("ch-1"), &voice, &HashMap::new()
            ),
            Err("session key does not match channel")
        );
        // Not on the roster at all.
        assert_eq!(
            authorize_wabidb_session_join(
                "user-3", "sock-c", "channel:ch-1", Some("ch-1"), &voice, &HashMap::new()
            ),
            Err("not a member of this channel")
        );
    }

    #[test]
    fn group_session_participant_may_join_channel_room() {
        let mut groups = HashMap::new();
        let mut session = empty_group("g-1");
        session.connected_participants.join("user-7", "sock-7", Value::Null);
        groups.insert("g-1".to_string(), session);
        assert!(authorize_wabidb_session_join(
            "user-7", "sock-7", "channel:g-1", Some("g-1"), &HashMap::new(), &groups
        )
        .is_ok());
        assert!(authorize_wabidb_session_join(
            "user-7", "other-device", "channel:g-1", Some("g-1"), &HashMap::new(), &groups
        ).is_err(), "another device must have its own call admission");
    }

    #[test]
    fn group_participants_have_one_device_owned_source_of_truth() {
        let mut participants = GroupCallParticipants::default();
        participants.join("user-1", "old", Value::Null);
        participants.join("user-1", "new", Value::Null);
        participants.join("user-2", "peer", Value::Null);
        assert_eq!(participants.len(), 2);
        assert_eq!(participants.leave_socket("unadmitted"), None);
        assert_eq!(participants.leave_socket("old"), Some(("user-1".into(), false)));
        assert!(participants.contains_socket("user-1", "new"));
        participants.join("user-1", "third", Value::Null);
        assert!(participants.remove("user-1"));
        assert!(!participants.contains_socket("user-1", "new"));
        assert!(!participants.contains_socket("user-1", "third"));
        assert!(participants.contains_socket("user-2", "peer"));
    }

    #[test]
    fn a_group_call_is_locked_while_every_device_in_it_can_lock_it() {
        let mut call = GroupCallParticipants::default();
        let after = |seconds| std::time::Instant::now() + std::time::Duration::from_secs(seconds);
        assert!(!call.can_all_lock(after(0)), "nobody is in it");
        call.join("user-1", "phone", json!("its card"));
        call.join("user-1", "computer", json!("its card"));
        call.join("user-2", "laptop", json!("its card"));
        assert!(call.can_all_lock(after(0)));
        for cannot in [Value::Null, json!(false)] {
            call.join("user-3", "old", cannot);
            assert!(!call.can_all_lock(after(60)));
            call.leave_socket("old");
            // The line may only have dropped.
            assert!(call.open_for_their_return(after(28)) && !call.can_all_lock(after(28)));
            assert!(!call.open_for_their_return(after(31)) && call.can_all_lock(after(31)));
        }
        // Nobody waits for one that can lock it. And another device of somebody in the call counts as well.
        call.join("user-4", "tablet", json!("its card"));
        call.leave_socket("tablet");
        assert!(call.can_all_lock(after(31)));
        call.join("user-1", "old", Value::Null);
        assert!(!call.can_all_lock(after(60)));
        let mut others = call.others("phone");
        others.sort_by_key(Value::to_string);
        assert_eq!(others, [json!(["user-1", "computer", "its card"]), json!(["user-1", "old", null]), json!(["user-2", "laptop", "its card"])]);
    }

    #[test]
    fn dm_join_requires_being_named_in_the_key() {
        // The key names both participants; only they may join.
        assert!(authorize_wabidb_session_join(
            "user-1", "sock-a", "dm:user-1:user-2", None, &HashMap::new(), &HashMap::new()
        )
        .is_ok());
        assert!(authorize_wabidb_session_join(
            "user-2", "sock-b", "dm:user-1:user-2", None, &HashMap::new(), &HashMap::new()
        )
        .is_ok());
        // Eavesdropper named in neither slot.
        assert_eq!(
            authorize_wabidb_session_join(
                "user-3", "sock-c", "dm:user-1:user-2", None, &HashMap::new(), &HashMap::new()
            ),
            Err("not a participant of this call")
        );
        // Malformed keys.
        assert_eq!(
            authorize_wabidb_session_join(
                "user-1", "sock-a", "dm:only-one", None, &HashMap::new(), &HashMap::new()
            ),
            Err("malformed dm session key")
        );
        assert_eq!(
            authorize_wabidb_session_join(
                "user-1", "sock-a", "dm:a:b:c", None, &HashMap::new(), &HashMap::new()
            ),
            Err("malformed dm session key")
        );
    }

    #[test]
    fn guests_and_unknown_sessions_rejected() {
        // Guests resolve to socket ids — no attested identity.
        assert_eq!(
            authorize_wabidb_session_join(
                "sock-a", "sock-a", "channel:ch-1", Some("ch-1"), &HashMap::new(), &HashMap::new()
            ),
            Err("authentication required")
        );
        // Arbitrary session shapes are refused.
        assert_eq!(
            authorize_wabidb_session_join(
                "user-1", "sock-a", "session-123", None, &HashMap::new(), &HashMap::new()
            ),
            Err("unsupported wabidb session")
        );
    }

    #[test]
    fn signaling_needs_shared_channel_group_or_dm_link() {
        let mut voice = HashMap::new();
        voice.insert(
            "vc-1".to_string(),
            vec![participant("sock-a", "user-1"), participant("sock-b", "user-2")],
        );
        // Shared voice channel — target by stable id and by socket id.
        assert!(signaling_consent_allowed(
            "user-1", "sock-a", "user-2", &voice, &HashMap::new(), None
        ));
        assert!(signaling_consent_allowed(
            "user-1", "sock-a", "sock-b", &voice, &HashMap::new(), Some("user-2")
        ));
        // No relationship.
        assert!(!signaling_consent_allowed(
            "user-1", "unjoined-sibling", "sock-b", &voice, &HashMap::new(), Some("user-2")
        ));
        assert!(!signaling_consent_allowed(
            "user-1", "sock-a", "unjoined-sibling", &voice, &HashMap::new(), Some("user-2")
        ));
        assert!(!signaling_consent_allowed(
            "user-9", "sock-z", "user-2", &voice, &HashMap::new(), None
        ));

        // DM link grants consent until forgotten.
        dm_link_remember("user-3", "user-4");
        assert!(signaling_consent_allowed(
            "user-3", "sock-c", "user-4", &HashMap::new(), &HashMap::new(), None
        ));
        dm_link_forget("user-3", "user-4");
        assert!(!signaling_consent_allowed(
            "user-3", "sock-c", "user-4", &HashMap::new(), &HashMap::new(), None
        ));

        // Group session consent.
        let mut groups = HashMap::new();
        let mut session = empty_group("g-1");
        session.connected_participants.join("user-5", "sock-e", Value::Null);
        session.connected_participants.join("user-6", "sock-f", Value::Null);
        groups.insert("g-1".to_string(), session);
        assert!(signaling_consent_allowed(
            "user-5", "sock-e", "user-6", &HashMap::new(), &groups, None
        ));
        assert!(!signaling_consent_allowed(
            "user-9", "sock-z", "user-6", &HashMap::new(), &groups, None
        ));

        // Never consent to signaling yourself an empty target.
        assert!(!signaling_consent_allowed(
            "user-1", "sock-a", "", &voice, &HashMap::new(), None
        ));
    }

    #[test]
    fn dm_link_clear_user_removes_only_that_user() {
        // Distinct ids from the other tests — the registry is global and
        // tests run in parallel.
        dm_link_remember("user-10", "user-11");
        dm_link_remember("user-12", "user-13");
        assert_eq!(dm_link_peers("user-10"), vec!["user-11"]);
        assert!(dm_link_peers("user-99").is_empty());
        dm_link_clear_user("user-10");
        assert!(!dm_link_exists("user-10", "user-11"));
        assert!(dm_link_peers("user-11").is_empty());
        assert_eq!(dm_link_peers("user-12"), vec!["user-13"]);
        assert!(dm_link_exists("user-12", "user-13"));
        dm_link_clear_user("user-13");
        assert!(!dm_link_exists("user-12", "user-13"));
    }

    #[test]
    fn a_ring_that_nobody_ended_runs_out() {
        let ring = OpenRing::new(json!({"userId": "user-30"}));
        let after = |seconds| ring.call_at(ring.since + std::time::Duration::from_secs(seconds));
        assert_eq!(after(44), Some(&json!({"userId": "user-30"})));
        assert_eq!(after(45), None);
    }

    #[test]
    fn who_went_away_while_it_rang_can_be_rung_again_once_that_ring_has_run_out() {
        let mut session = empty_group("g");
        for account in ["user-31", "user-32"] {
            session.invited_participants.insert(account.to_string(), OpenRing::new(json!({})));
        }
        let after = |seconds| std::time::Instant::now() + std::time::Duration::from_secs(seconds);
        assert!(!session.invited_left("user-31", after(10)) && !session.invited_left("user-33", after(10)));
        session.forget_who_left(after(40));
        assert_eq!(session.invited_participants.len(), 2, "it still rings");
        // Who is there and lets it ring is not rung again by each person who joins.
        session.forget_who_left(after(46));
        assert!(session.invited_participants.keys().eq(["user-32"]));
        assert!(session.invited_left("user-32", after(46)) && session.invited_participants.is_empty());
    }

    #[test]
    fn dm_ring_accept_turns_one_ring_into_one_link() {
        // Distinct ids from the other tests — the registry is global.
        assert!(!dm_ring_accept("user-20", "user-21"), "no ring, no link");
        assert!(!dm_link_exists("user-20", "user-21"));
        dm_ring_remember("user-20", "user-21", json!({}));
        assert!(!dm_ring_accept("user-21", "user-20"), "only the callee answers");
        assert!(dm_ring_accept("user-20", "user-21"));
        assert!(!dm_ring_exists("user-20", "user-21"));
        assert!(dm_link_exists("user-21", "user-20"));
        assert!(!dm_ring_accept("user-20", "user-21"), "a ring is accepted once");
        // A cancel after the accept finds no ring but the link.
        assert!(!dm_ring_forget("user-20", "user-21"));
        dm_link_forget("user-20", "user-21");
        assert!(!dm_link_exists("user-20", "user-21"));
    }

    #[test]
    fn media_rate_bucket_drops_floods_and_refills() {
        let socket = "rate-test-socket";
        // Well under burst: allowed.
        assert!(media_rate_allow(socket, 1_000));
        // Drain the message burst.
        let mut allowed = 0;
        for _ in 0..5_000 {
            if media_rate_allow(socket, 1) {
                allowed += 1;
            }
        }
        // ~burst-size messages pass, the rest drop, and it is finite.
        assert!(allowed > 100 && allowed <= 1_700, "allowed={allowed}");
        // Oversized envelopes are dropped immediately by the byte bucket.
        assert!(!media_rate_allow(socket, 100_000_000));
        media_rate_forget(socket);
    }

    #[test]
    fn dm_media_room_key_matches_client_derivation() {
        // Mirror of the client's wabidbDmSessionKey: digits normalize to
        // `user-{n}`, the pair sorts LEXICOGRAPHICALLY (user-10 < user-2 —
        // same as JS string sort), key = `dm:{first}:{second}`.
        assert_eq!(dm_media_room_key("user-2", "user-10"), "dm:user-10:user-2");
        assert_eq!(dm_media_room_key("user-10", "user-2"), "dm:user-10:user-2");
        // Raw numeric ids (envelope form) normalize identically.
        assert_eq!(dm_media_room_key("2", "user-10"), "dm:user-10:user-2");
        // Non-user ids (never valid participants) still derive deterministically.
        assert_eq!(dm_media_room_key("a", "b"), "dm:a:b");
    }

    #[test]
    fn header_cache_keeps_first_two_and_replaces_on_seq_reset() {
        let _fixture = isolated_header_cache();
        let session = "hdr-c1";
        let envelope = |seq: u64| {
            json!({"sessionId": session, "userId": "2", "kind": "audio",
                   "seq": seq, "payload": format!("p{seq}")})
        };
        wabidb_header_cache_remember(session, "2:mic", 0, &envelope(0));
        wabidb_header_cache_remember(session, "2:mic", 1, &envelope(1));
        // seq 2+ is not a header envelope — never cached.
        wabidb_header_cache_remember(session, "2:mic", 2, &envelope(2));
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0]["seq"], json!(0));
        assert_eq!(snap[1]["seq"], json!(1));
        // Encoder restart: seq resets to 0 and the old entry is REPLACED.
        wabidb_header_cache_remember(session, "2:mic", 0, &envelope(0));
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0]["payload"], json!("p0"));
    }

    /// What the real encoder makes of the head and the tags when it is asked in time, and
    /// when two pieces of sound went out before.
    const HEAD: &str = "T2dnUwACAAAAAAAAAAAHAAAAAAAAAOYuMYABE09wdXNIZWFkAQEAD4C7AAAAAAA=";
    const TAGS: &str = "T2dnUwAAAAAAAAAAAAAHAAAAAQAAAN0NFAkBGk9wdXNUYWdzCgAAAFJlY29yZGVySlMAAAAA";
    const LATE_HEAD: &str = "T2dnUwACwBIAAAAAAAAHAAAAAgAAALeB4Y8BE09wdXNIZWFkAQEAD4C7AAAAAAA=";
    const LATE_TAGS: &str = "T2dnUwAA//////////8HAAAAAwAAAJ/fHtcBGk9wdXNUYWdzCgAAAFJlY29yZGVySlMAAAAA";

    #[test]
    fn a_header_is_known_by_what_is_in_it_and_gets_the_numbers_of_a_header() {
        let place = |seq: u64, payload: &str| {
            let mut envelope = json!({"kind": "audio", "seq": seq, "payload": payload});
            let place = header_place(&mut envelope);
            assert_eq!(envelope["seq"], json!(seq), "a piece stays where it is in the row");
            (place, envelope["payload"].as_str().unwrap().to_string())
        };
        for (seq, head, tags) in [(0, HEAD, TAGS), (2, LATE_HEAD, LATE_TAGS), (12, LATE_HEAD, LATE_TAGS)] {
            assert_eq!(place(seq, head), (Some(0), HEAD.to_string()));
            assert_eq!(place(seq + 1, tags), (Some(1), TAGS.to_string()));
        }
        // Sound is never a header, not even as the first piece, be it short or long.
        let short = HEAD.replace("9wdXNIZWFk", "9wdXNzb3Vu"); // "Opussoun"
        let long = format!("{OGG_PAGE}{}", "A".repeat(HEADER_PAGE_MAX));
        for sound in [&short, &long] {
            assert_ne!(sound.as_str(), HEAD);
            assert_eq!(place(0, sound), (None, sound.to_string()));
        }
        // What is no page at all goes by its place.
        for (seq, kept) in [(0, Some(0)), (1, Some(1)), (2, None)] {
            assert_eq!(place(seq, "c2VhbGVk").0, kept);
        }
        // Cut off or broken: nobody keeps it, and nothing falls over.
        for broken in [OGG_PAGE.to_string(), format!("{OGG_PAGE}!"), HEAD[..36].to_string(), HEAD[..44].to_string()] {
            assert_eq!(place(0, &broken), (None, broken.clone()));
        }
        assert_eq!(header_place(&mut json!({"payload": HEAD})), None);
    }

    #[test]
    fn whoever_comes_later_gets_a_late_header_as_the_first_two_pieces() {
        let _fixture = isolated_header_cache();
        let session = "hdr-late";
        for (seq, payload) in [(2, LATE_HEAD), (3, LATE_TAGS)] {
            let mut envelope = json!({"seq": seq, "payload": payload});
            let place = header_place(&mut envelope).unwrap();
            wabidb_header_cache_remember(session, "2:mic", place, &envelope);
        }
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap, [json!({"seq": 0, "payload": HEAD}), json!({"seq": 1, "payload": TAGS})]);
    }

    #[test]
    fn header_cache_keeps_streams_separate_per_sender() {
        let _fixture = isolated_header_cache();
        // Mic + screen-share audio are two opus streams from ONE user: the
        // screen stream's headers must never evict the mic's (the key is
        // stream-qualified — see the caller in media_reactions_signaling).
        let session = "hdr-c3";
        for (stream, seq) in [("mic", 0u64), ("mic", 1), ("screen", 0), ("screen", 1)] {
            let envelope = json!({"sessionId": session, "userId": "2",
                                   "kind": "audio", "source": stream,
                                   "seq": seq, "payload": format!("{stream}-{seq}")});
            wabidb_header_cache_remember(session, &format!("2:{stream}"), seq, &envelope);
        }
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap.len(), 4, "both streams keep their two headers");
        // A screen-stream restart does not touch the mic's headers.
        let restart = json!({"sessionId": session, "userId": "2",
                              "kind": "audio", "source": "screen", "seq": 0, "payload": "s-new"});
        wabidb_header_cache_remember(session, "2:screen", 0, &restart);
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap.len(), 3);
        assert!(
            snap.iter().any(|e| e["payload"] == json!("mic-0") && e["seq"] == json!(0)),
            "mic headers survive the screen stream restart"
        );
    }

    #[test]
    fn header_cache_isolates_same_account_devices_and_forgets_only_departed_socket() {
        let _fixture = isolated_header_cache();
        let session = "hdr-device-isolation";
        for device in ["device-a", "device-b"] {
            for source in ["mic", "screen"] {
                for seq in 0..2 {
                    let envelope = json!({ "sessionId": session, "userId": "2", "senderSocket": device, "source": source, "seq": seq, "payload": "header" });
                    wabidb_header_cache_remember(session, &format!("2:{device}:{source}"), seq, &envelope);
                }
            }
        }
        assert_eq!(wabidb_header_cache_snapshot(session).len(), 8);
        wabidb_header_cache_forget_socket("device-a");
        let remaining = wabidb_header_cache_snapshot(session);
        assert_eq!(remaining.len(), 4);
        assert!(remaining.iter().all(|e| e["senderSocket"] == "device-b"));
        wabidb_header_cache_forget_socket("device-b");
        assert!(wabidb_header_cache_snapshot(session).is_empty());
    }

    #[test]
    fn header_cache_snapshots_multiple_senders_deterministically() {
        let _fixture = isolated_header_cache();
        let session = "hdr-c2";
        for (sender, seq) in [("3:mic", 0u64), ("3:mic", 1), ("9:mic", 0), ("9:mic", 1)] {
            let envelope = json!({"sessionId": session,
                                   "userId": sender.split(':').next().unwrap(),
                                   "kind": "audio", "seq": seq, "payload": "x"});
            wabidb_header_cache_remember(session, sender, seq, &envelope);
        }
        let snap = wabidb_header_cache_snapshot(session);
        assert_eq!(snap.len(), 4);
        // Senders ordered by id ("3" before "9"), headers in seq order.
        assert_eq!(snap[0]["userId"], json!("3"));
        assert_eq!(snap[2]["userId"], json!("9"));
        assert_eq!(snap[0]["seq"], json!(0));
        assert_eq!(snap[1]["seq"], json!(1));
        // Unknown sessions snapshot empty.
        assert!(wabidb_header_cache_snapshot("hdr-never").is_empty());
    }

    #[test]
    fn header_cache_is_bounded_by_session_cap() {
        let _fixture = isolated_header_cache();
        for i in 0..(HEADER_CACHE_MAX_SESSIONS + 40) {
            let session = format!("hdr-cap-{i}");
            let envelope = json!({"sessionId": session, "userId": "2",
                                   "kind": "audio", "seq": 0, "payload": "x"});
            wabidb_header_cache_remember(&session, "2", 0, &envelope);
        }
        let cache = wabidb_header_cache().read().expect("header cache lock");
        assert!(
            cache.len() <= HEADER_CACHE_MAX_SESSIONS,
            "cache.len()={} cap={}",
            cache.len(),
            HEADER_CACHE_MAX_SESSIONS
        );
    }

    #[test]
    fn recording_presence_registry_round_trips() {
        let socket = "rec-pres-test-socket";
        assert!(recording_presence_remove(socket).is_none());
        let entry = RecordingPresenceEntry {
            stable_id: "user-42".to_string(),
            username: "recorder".to_string(),
            scope: "channel".to_string(),
            channel_ids: vec!["ch-1".to_string()],
            told: RecordingTold::new(),
            recording_id: String::new(),
            peer: None,
        };
        assert!(recording_presence_upsert(socket, entry.clone()).is_none());
        // A scope switch returns the previous entry so its deactivation can
        // be broadcast before the new state lands.
        let next = RecordingPresenceEntry {
            stable_id: "user-42".to_string(),
            username: "recorder".to_string(),
            scope: "direct".to_string(),
            channel_ids: vec![],
            told: RecordingTold::new(),
            recording_id: String::new(),
            peer: None,
        };
        assert_eq!(recording_presence_upsert(socket, next.clone()), Some(entry));
        assert_eq!(recording_presence_remove(socket), Some(next));
        assert!(recording_presence_remove(socket).is_none());
    }

    #[test]
    fn recording_presence_drop_channel_narrows_then_forgets() {
        let socket = "rec-pres-drop-test-socket";
        let entry = RecordingPresenceEntry {
            stable_id: "user-43".to_string(),
            username: "recorder".to_string(),
            scope: "channel".to_string(),
            channel_ids: vec!["ch-a".to_string(), "ch-b".to_string()],
            told: RecordingTold::new(),
            recording_id: String::new(),
            peer: None,
        };
        recording_presence_upsert(socket, entry.clone());
        assert!(recording_presence_drop_channel(socket, "ch-c", false).is_none());
        let dropped = recording_presence_drop_channel(socket, "ch-a", false).unwrap();
        assert_eq!(dropped.channel_ids, vec!["ch-a".to_string()]);
        assert!(recording_presence_drop_channel(socket, "ch-a", false).is_none());
        assert_eq!(recording_presence_drop_channel(socket, "ch-b", false).unwrap().channel_ids, vec!["ch-b".to_string()]);
        assert!(recording_presence_remove(socket).is_none());
        // A group recording is not a voice roster slot's to withdraw.
        recording_presence_upsert(socket, RecordingPresenceEntry { scope: "group".to_string(), ..entry });
        assert!(recording_presence_drop_channel(socket, "ch-a", false).is_none());
        assert!(recording_presence_drop_channel(socket, "ch-a", true).is_some());
        assert!(recording_presence_remove(socket).is_some());
    }
}
