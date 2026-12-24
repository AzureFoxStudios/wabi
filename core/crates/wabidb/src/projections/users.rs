use crate::engine::locks::ProjectionState;
use crate::error::Result;
use crate::format::versioned::{self, RecordFormat};
use crate::projections::codec::RecordCodec;
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::query::{apply_limit, UsersFilter, QueryableProjection};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserRecord {
    pub user_id: u64,
    pub username: String,
    pub handle: Option<String>,
    pub color: String,
    pub password_hash: String,
    pub is_registered: bool,
    pub is_active: bool,
    pub created_at_micros: i64,
    pub last_seen_micros: i64,
    pub profile_picture: Option<String>,
    pub username_font: Option<String>,
    pub bio: Option<String>,
    pub status_message: Option<String>,
}

impl RecordCodec for UserRecord {
    fn codec_name() -> &'static str {
        "users"
    }

    fn encode(&self) -> Vec<u8> {
        encode_record(self)
    }

    fn decode(buf: &[u8]) -> Result<Self> {
        decode_record(buf)
    }
}

impl From<UserRecord> for crate::domain::User {
    fn from(r: UserRecord) -> Self {
        Self {
            user_id: r.user_id,
            username: r.username,
            handle: r.handle,
            color: r.color,
            password_hash: r.password_hash,
            is_registered: r.is_registered,
            is_active: r.is_active,
            is_bot: false,
            created_at_micros: r.created_at_micros,
            last_seen_micros: r.last_seen_micros,
            profile_picture: r.profile_picture,
            username_font: r.username_font,
            bio: r.bio,
            status_message: r.status_message,
        }
    }
}

/// Versioned durable layout of [`UserRecord`]; see `format::versioned`.
const FORMAT: RecordFormat = RecordFormat::new(*b"USER", "users projection");

pub fn encode_record(r: &UserRecord) -> Vec<u8> {
    versioned::encode_v1(&FORMAT, r)
}

/// Pre-profile-fields layout (before profile_picture/username_font/bio/status_message).
/// Historical `user_registered` events on Tim/prod used this shape. Postcard is not
/// forward-compatible when new trailing fields are required, so decode must fall back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct UserRecordV1 {
    user_id: u64,
    username: String,
    handle: Option<String>,
    color: String,
    password_hash: String,
    is_registered: bool,
    is_active: bool,
    created_at_micros: i64,
    last_seen_micros: i64,
}

impl From<UserRecordV1> for UserRecord {
    fn from(r: UserRecordV1) -> Self {
        Self {
            user_id: r.user_id,
            username: r.username,
            handle: r.handle,
            color: r.color,
            password_hash: r.password_hash,
            is_registered: r.is_registered,
            is_active: r.is_active,
            created_at_micros: r.created_at_micros,
            last_seen_micros: r.last_seen_micros,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        }
    }
}

/// Decode a `UserRecord`. Versioned bytes decode by their version byte;
/// unversioned bytes (written before Task 3.1) use the old fallback below.
pub fn decode_record(buf: &[u8]) -> Result<UserRecord> {
    versioned::decode(
        &FORMAT,
        buf,
        |version, body| match version {
            1 => Some(versioned::payload(&FORMAT, body)),
            _ => None,
        },
        decode_unversioned,
    )
}

fn decode_unversioned(buf: &[u8]) -> Result<UserRecord> {
    // Prefer current schema, then legacy v1 (no profile fields).
    if let Ok(r) = postcard::from_bytes::<UserRecord>(buf) {
        return Ok(r);
    }
    if let Ok(r) = postcard::from_bytes::<UserRecordV1>(buf) {
        return Ok(UserRecord::from(r));
    }
    Err(crate::error::WabiError::Corrupt {
        location: "users projection".into(),
        detail: "postcard decode failed for UserRecord and UserRecordV1".into(),
    })
}

pub fn encode_key(user_id: u64) -> Vec<u8> {
    user_id.to_be_bytes().to_vec()
}

pub struct UsersProjection;

/// The server-made service bot's username. Members are refused this name
/// before it reaches WabiDB, so a new account with exactly this name comes
/// from the server or the owner's bot API; for it only exact copies clash,
/// and a member's look-alike name never blocks it.
pub const SERVICE_BOT_NAME: &str = "hermes-bot";

/// How a new name clashes with an existing username or handle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Clash {
    /// The same name once case and compatibility forms (fullwidth letters,
    /// ligatures) are set aside.
    Exact,
    /// A different name that is drawn the same: letters from another
    /// alphabet or Unicode TR39 confusables such as 0/O or I/l.
    LookAlike,
}

/// NFKC of the trimmed name without emoji style marks (U+FE00..U+FE0F) and
/// joiners (U+200D), and with one space for each run of spaces. The marks and
/// the further spaces are not drawn, so two names that differ only in them
/// look the same and count as the same name.
fn nfkc_trimmed(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let name: String = name
        .chars()
        .filter(|c| !matches!(c, '\u{200D}' | '\u{FE00}'..='\u{FE0F}'))
        .nfkc()
        .collect();
    name.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Countries and territories whose flag is the same picture: the United States and its
/// outlying islands, Norway with Bouvet and Svalbard, France with Saint Martin and
/// Clipperton, Australia with Heard, Spain with Ceuta and Melilla, the two codes of the
/// Chagos islands; and Romania with Chad, Indonesia with Monaco, which nobody tells apart
/// at the size of a letter.
const TWIN_FLAGS: &[&[&[u8; 2]]] = &[
    &[b"US", b"UM"], &[b"NO", b"BV", b"SJ"], &[b"FR", b"MF", b"CP"], &[b"AU", b"HM"],
    &[b"ES", b"EA"], &[b"IO", b"DG"], &[b"RO", b"TD"], &[b"ID", b"MC"],
];
/// The first of the 26 characters a flag is written with, two for each flag.
const FLAG_A: u32 = 0x1F1E6;

fn flag_letter(c: char) -> Option<u8> {
    let at = u32::from(c).checked_sub(FLAG_A).filter(|at| *at < 26)?;
    Some(b'A' + at as u8)
}

/// The name with emoji that many devices draw alike made equal: every family
/// becomes one picture, the England, Scotland and Wales flags become the
/// black flag that older fonts show for them, and a flag of `TWIN_FLAGS` becomes
/// the first of its group.
///
/// Known limits: digits beside right-to-left letters can change places on screen,
/// and some fonts draw every pair of flag letters that is no country as the same
/// unknown flag. Such twins are not found.
fn same_picture(name: &str) -> String {
    const FAMILY: char = '\u{1F46A}';
    let person = |c: char| matches!(c, '\u{1F466}'..='\u{1F469}');
    let name: Vec<char> = name
        .chars()
        .filter(|c| !matches!(c, '\u{E0020}'..='\u{E007F}'))
        .collect();
    let mut out = String::with_capacity(name.len());
    let mut i = 0;
    while i < name.len() {
        let start = i;
        if let (Some(first), Some(second)) = (flag_letter(name[i]), name.get(i + 1).and_then(|c| flag_letter(*c))) {
            let flag = [first, second];
            let shown = TWIN_FLAGS.iter().find(|twins| twins.contains(&&flag)).map_or(flag, |twins| *twins[0]);
            out.extend(shown.map(|letter| char::from_u32(FLAG_A + u32::from(letter - b'A')).unwrap_or(' ')));
            i += 2;
            continue;
        }
        while person(name[i]) && name.get(i + 1) == Some(&'\u{200D}') && name.get(i + 2).is_some_and(|c| person(*c)) {
            i += 2;
        }
        out.push(if i > start { FAMILY } else { name[i] });
        i += 1;
    }
    out
}

/// Exact identity of a name: NFKC of the trimmed name, lowercased. Stricter
/// than plain lowercase, so nothing it admits was refused before.
fn exact_key(name: &str) -> String {
    nfkc_trimmed(name).to_lowercase()
}

/// Longer than this (in bytes) nobody's name is; comparing a typed text of
/// megabytes with every account would cost seconds.
pub const MAX_TYPED_NAME: usize = 1024;

/// One key for every way of typing a name or `@handle` that can lead to the
/// same account at sign-in. For counting tries only, never for identity.
pub fn login_name_key(typed: &str) -> String {
    // Far longer than any name: one key for all, without the work.
    if typed.len() > MAX_TYPED_NAME {
        return String::new();
    }
    let key = exact_key(&typed.to_lowercase());
    // A capital sigma becomes one small form or the other, by its place in the
    // word, so both count as one.
    exact_key(key.strip_prefix('@').unwrap_or(&key)).replace('ς', "σ")
}

/// Two TR39 skeleton keys of a name. Both are needed: the skeleton of the
/// name as typed catches `Iris`/`lris`, the skeleton of its lowercase form
/// catches `R\u{043e}NIN`/`ronin`.
pub fn name_keys(name: &str) -> [String; 2] {
    use unicode_security::confusable_detection::skeleton;
    let name: String = nfkc_trimmed(&same_picture(name)).chars().map(large_letter).collect();
    let typed: String = skeleton(&name).collect();
    let lower: String = skeleton(&name.to_lowercase()).collect();
    [undoubled_dots(&typed), undoubled_dots(&lower)]
}

/// The letter a small capital is drawn like (a Latin alphabet the TR39 table
/// leaves out).
fn large_letter(c: char) -> char {
    const SMALL: &str = "ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡʏᴢ";
    const LARGE: &str = "ABCDEFGHIJKLMNOPQRSTUVWYZ";
    SMALL.chars().position(|small| small == c).and_then(|at| LARGE.chars().nth(at)).unwrap_or(c)
}

/// Lowercase, without a dot placed on a letter that already has one.
fn undoubled_dots(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for c in key.to_lowercase().chars() {
        if c != '\u{0307}' || !out.ends_with(['i', 'j', 'l', '\u{0131}', '\u{0237}']) {
            out.push(c);
        }
    }
    out
}

/// How a name nobody may come near is drawn in capitals, where i becomes I and
/// passes for l or 1. A new name that is typed like it (`RON1N`, `RONlN` for
/// `ronin`) is refused. One way only: `iena` beside `lena` is another name.
fn capitals_key(guarded: &str) -> String {
    let [typed, _] = name_keys(&guarded.to_uppercase());
    typed
}

/// Whether new name `a` clashes with existing name `b`. Exact copies always
/// clash; look-alikes clash only when `refuse_lookalikes` is set.
pub fn names_clash(a: &str, b: &str, refuse_lookalikes: bool) -> Option<Clash> {
    if exact_key(a) == exact_key(b) {
        return Some(Clash::Exact);
    }
    if refuse_lookalikes {
        let (a, b) = (name_keys(a), name_keys(b));
        if a.iter().any(|key| b.contains(key)) {
            return Some(Clash::LookAlike);
        }
    }
    None
}

/// How strictly a new name is compared, read at admission.
#[derive(Debug, Clone, Copy)]
pub struct NameRule {
    refuse_lookalikes: bool,
    owner: Option<u64>,
}

impl NameRule {
    pub fn current(state: &ProjectionState) -> Self {
        Self {
            refuse_lookalikes: state.lookalike_names_refused(),
            owner: crate::projections::owner::OwnerProjection::get_owner(state),
        }
    }

    /// Whether the owner relaxed the rule to exact copies.
    pub fn relaxed(&self) -> bool {
        !self.refuse_lookalikes
    }

    /// `names_clash` against one existing account's username or handle.
    /// Relaxed never reaches the server owner's name or the service bot's:
    /// passing for either is worth more than a free choice of name.
    pub fn clash(&self, new: &str, holder: u64, holder_username: &str, existing: &str) -> Option<Clash> {
        let protected = self.owner == Some(holder)
            || holder_username.trim().eq_ignore_ascii_case(SERVICE_BOT_NAME);
        names_clash(new, existing, self.refuse_lookalikes || protected)
            .or_else(|| (protected && name_keys(new)[0] == capitals_key(existing)).then_some(Clash::LookAlike))
    }
}

/// Existing accounts whose usernames or handles look alike, whatever the
/// owner's setting says: groups of two or more ids, lowest first. An account
/// whose own username and handle look alike is not a group. Names near the
/// owner's or the service bot's are compared as closely as a new name is.
pub fn group_name_clashes<'a>(
    accounts: impl IntoIterator<Item = (u64, &'a str, Option<&'a str>)>,
    owner: Option<u64>,
) -> Vec<Vec<u64>> {
    use std::collections::{BTreeMap, HashMap};
    fn root(parent: &mut BTreeMap<u64, u64>, id: u64) -> u64 {
        let mut top = id;
        while parent[&top] != top {
            top = parent[&top];
        }
        parent.insert(id, top);
        top
    }
    let accounts: Vec<_> = accounts.into_iter().collect();
    let guarded: std::collections::HashSet<String> = accounts
        .iter()
        .filter(|(id, username, _)| owner == Some(*id) || username.trim().eq_ignore_ascii_case(SERVICE_BOT_NAME))
        .flat_map(|(_, username, handle)| std::iter::once(*username).chain(*handle))
        .map(capitals_key)
        .collect();
    let mut parent = BTreeMap::new();
    let mut first_with: HashMap<String, u64> = HashMap::new();
    for (id, username, handle) in accounts {
        parent.entry(id).or_insert(id);
        for name in std::iter::once(username).chain(handle) {
            // Two names clash exactly when they share one of these keys.
            let [typed, lower] = name_keys(name);
            let own = owner == Some(id) || username.trim().eq_ignore_ascii_case(SERVICE_BOT_NAME);
            let near = if own { Some(capitals_key(name)) } else { Some(typed.clone()).filter(|key| guarded.contains(key)) }
                .map(|key| format!("g{key}"));
            for key in [format!("x{}", exact_key(name)), format!("k{typed}"), format!("k{lower}")].into_iter().chain(near) {
                let other = *first_with.entry(key).or_insert(id);
                let (a, b) = (root(&mut parent, id), root(&mut parent, other));
                parent.insert(a.max(b), a.min(b));
            }
        }
    }
    let ids: Vec<u64> = parent.keys().copied().collect();
    let mut groups: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
    for id in ids {
        groups.entry(root(&mut parent, id)).or_default().push(id);
    }
    groups.into_values().filter(|group| group.len() > 1).collect()
}

/// The rule for a new service-bot account: only today's exact copies
/// (case aside) clash, so no member's name can keep the bot from being made.
fn service_bot_clash(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

/// Admission only: older duplicate names remain replayable. The sequencer
/// isolates identity writes, so every check observes preceding applied names.
pub fn preflight_command(
    events: &[crate::sequencer::types::EventToWrite], state: &ProjectionState,
) -> Result<()> {
    if !events.iter().any(|event| matches!(event.event_type.as_str(), "user_registered" | "user_updated" | "owner_claimed")) {
        return Ok(());
    }
    let mut users = UsersProjection.query(state, &UsersFilter::default())?;
    let rule = NameRule::current(state);
    for event in events {
        if event.event_type == "owner_claimed" {
            let owner: crate::projections::owner::OwnerRecord = serde_json::from_slice(&event.plaintext)
                .map_err(|_| crate::error::WabiError::Validation {
                    command: "user_identity".into(), reason: "invalid ownership target".into(),
                })?;
            if !users.iter().any(|user| user.user_id == owner.owner_user_id && user.is_active
                && user.is_registered && !user.password_hash.is_empty()) {
                return Err(crate::error::WabiError::Validation {
                    command: "user_identity".into(), reason: "ownership target no longer qualifies".into(),
                });
            }
            continue;
        }
        if !matches!(event.event_type.as_str(), "user_registered" | "user_updated") { continue; }
        let record = decode_record(&event.plaintext)?;
        let registered = event.event_type == "user_registered";
        if !registered {
            let current = users.iter().find(|user| user.user_id == record.user_id)
                .ok_or_else(|| crate::error::WabiError::Validation {
                    command: "user_identity".into(), reason: "account no longer exists".into(),
                })?;
            // Only a byte-identical re-save skips the check: name_keys depends
            // on letter case (capital I is drawn like small l), so a case
            // change alone can make a look-alike.
            if record.username.is_empty() || record.username == current.username {
                continue;
            }
        }
        if record.username.trim().is_empty() {
            return Err(crate::error::WabiError::Validation {
                command: "user_identity".into(), reason: "username cannot be empty".into(),
            });
        }
        let service_bot = registered && record.username.trim().eq_ignore_ascii_case(SERVICE_BOT_NAME);
        let clashes = |new: &str, user: &UserRecord, existing: &str| if service_bot {
            service_bot_clash(new, existing)
        } else {
            rule.clash(new, user.user_id, &user.username, existing).is_some()
        };
        let name = record.username.as_str();
        if users.iter().any(|user| (registered || user.user_id != record.user_id)
            && (clashes(name, user, &user.username)
                || user.handle.as_ref().is_some_and(|handle| clashes(name, user, handle)))) {
            return Err(crate::error::WabiError::Validation {
                command: "user_identity".into(), reason: "username is already taken".into(),
            });
        }
        if let Some(handle) = record.handle.as_ref().filter(|_| registered) {
            if users.iter().any(|user| clashes(handle, user, &user.username)
                || user.handle.as_ref().is_some_and(|other| clashes(handle, user, other))) {
                return Err(crate::error::WabiError::Validation {
                    command: "user_identity".into(), reason: "handle is already taken".into(),
                });
            }
        }
        if registered { users.push(record); }
        else if let Some(current) = users.iter_mut().find(|user| user.user_id == record.user_id) {
            current.username = record.username;
        }
    }
    Ok(())
}

impl Projection for UsersProjection {
    fn event_type(&self) -> &str {
        "user_registered"
    }

    fn event_types(&self) -> Vec<&str> {
        vec!["user_registered", "user_updated"]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: UserRecord = decode_record(&event.payload)?;
        if event.event_type == "user_registered" {
            // Override with the commit_seq so the user_id is always unique
            // and matches what the adapter returned to the caller.
            record.user_id = event.commit_seq;
        } else {
            // user_updated patches an existing record in place.
            let key = encode_key(record.user_id);
            if let Some(existing_bytes) = state.get("users", &key) {
                if let Ok(mut existing) = decode_record(&existing_bytes) {
                    // Credential-only patches do not repeat a stale login name.
                    if !record.username.is_empty() && record.username != existing.username {
                        existing.username = record.username;
                    }
                    if let Some(color) = record.color.strip_prefix("\0") {
                        existing.color = color.to_string();
                    } else if !record.color.is_empty() {
                        existing.color = record.color.clone();
                    }
                    if record.profile_picture.is_some() {
                        existing.profile_picture = record.profile_picture.clone();
                    }
                    if record.username_font.is_some() {
                        existing.username_font = record.username_font.clone();
                    }
                    if record.bio.is_some() {
                        existing.bio = record.bio.clone();
                    }
                    if record.status_message.is_some() {
                        existing.status_message = record.status_message.clone();
                    }
                    // Non-empty password_hash in the event replaces the stored hash.
                    if !record.password_hash.is_empty()
                        && record.password_hash != existing.password_hash
                    {
                        existing.password_hash = record.password_hash.clone();
                    }
                    record = existing;
                }
            }
        }
        let key = encode_key(record.user_id);
        let value = encode_record(&record);
        state.insert("users", key, value, event.commit_seq);
        Ok(())
    }
}

impl QueryableProjection for UsersProjection {
    type Record = UserRecord;
    type Filter = UsersFilter;

    fn query(&self, state: &ProjectionState, filter: &UsersFilter) -> Result<Vec<UserRecord>> {
        let mut results = Vec::new();
        match filter.user_id {
            // user_id is the full key, so this is a direct lookup.
            Some(user_id) => {
                let key = encode_key(user_id);
                if let Some(bytes) = state.get("users", &key) {
                    let record = decode_record(&bytes)?;
                    if let Some(active) = filter.is_active {
                        if record.is_active != active {
                            return Ok(results);
                        }
                    }
                    results.push(record);
                }
            }
            None => {
                let mut failure = None;
                state.for_each("users", |_key, value| {
                    if failure.is_some() { return; }
                    match decode_record(value) {
                        Ok(record) => {
                            if let Some(active) = filter.is_active {
                                if record.is_active != active { return; }
                            }
                            results.push(record);
                        }
                        Err(error) => failure = Some(error),
                    }
                });
                if let Some(error) = failure { return Err(error); }
            }
        }
        apply_limit(&mut results, filter.limit);
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_decode_roundtrip() {
        let r = UserRecord {
            user_id: 42,
            username: "alice".into(),
            handle: Some("alice_handle".into()),
            color: "blue".into(),
            password_hash: "argon2:hash".into(),
            is_registered: true,
            is_active: true,
            created_at_micros: 1_000_000,
            last_seen_micros: 2_000_000,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
    }

    #[test]
    fn encode_decode_no_handle() {
        let r = UserRecord {
            user_id: 7,
            username: "bob".into(),
            handle: None,
            color: "red".into(),
            password_hash: "hash".into(),
            is_registered: true,
            is_active: false,
            created_at_micros: 1_000_000,
            last_seen_micros: 1_000_000,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
        assert_eq!(decoded.handle, None);
        assert!(!decoded.is_active);
    }

    #[test]
    fn decode_legacy_v1_user_record() {
        let legacy = UserRecordV1 {
            user_id: 0,
            username: "wabi".into(),
            handle: Some("wabi".into()),
            color: "#98D8C8".into(),
            password_hash: "$2b$12$legacyhash".into(),
            is_registered: true,
            is_active: true,
            created_at_micros: 1_000_000,
            last_seen_micros: 1_000_000,
        };
        let buf = postcard::to_allocvec(&legacy).unwrap();
        // Must not require the newer trailing Option fields.
        let decoded = decode_record(&buf).expect("v1 fallback decode");
        assert_eq!(decoded.username, "wabi");
        assert_eq!(decoded.password_hash, "$2b$12$legacyhash");
        assert_eq!(decoded.profile_picture, None);
        assert_eq!(decoded.bio, None);

        // Typed list/direct queries must retain the same legacy fallback.
        let state = ProjectionState::new();
        state.insert("users", encode_key(legacy.user_id), buf, 1);
        assert_eq!(UsersProjection.query(&state, &UsersFilter::default()).unwrap(), vec![decoded.clone()]);
        assert_eq!(UsersProjection.query(&state, &UsersFilter { user_id: Some(legacy.user_id), ..Default::default() }).unwrap(), vec![decoded]);
    }

    #[test]
    fn typed_queries_reject_corrupt_users_instead_of_hiding_accounts() {
        let state = ProjectionState::new();
        state.insert("users", encode_key(42), vec![0xff], 1);
        for filter in [UsersFilter::default(), UsersFilter { user_id: Some(42), ..Default::default() },
            UsersFilter { is_active: Some(true), limit: Some(1), ..Default::default() }] {
            assert!(UsersProjection.query(&state, &filter).is_err());
        }
    }

    #[test]
    fn insert_and_lookup() {
        let state = ProjectionState::new();
        let proj = UsersProjection;

        let r = UserRecord {
            user_id: 42,
            username: "alice".into(),
            handle: None,
            color: "blue".into(),
            password_hash: "hash".into(),
            is_registered: true,
            is_active: true,
            created_at_micros: 1_000_000,
            last_seen_micros: 1_000_000,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };

        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "users".into(),
            event_type: "user_registered".into(),
            payload: encode_record(&r),
        };

        proj.apply(&event, &state).unwrap();

        let key = encode_key(1); // handler overrides user_id with commit_seq
        let stored = state.get("users", &key).unwrap();
        let decoded = decode_record(&stored).unwrap();
        assert_eq!(decoded.user_id, 1);
        assert_eq!(decoded.username, "alice");
    }

    #[test]
    fn missing_returns_none() {
        let state = ProjectionState::new();
        let key = encode_key(99);
        assert!(state.get("users", &key).is_none());
    }

    #[test]
    fn event_type_returns_correct() {
        let proj = UsersProjection;
        assert_eq!(proj.event_type(), "user_registered");
    }

    #[test]
    fn bad_payload_returns_error() {
        let state = ProjectionState::new();
        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "users".into(),
            event_type: "user_registered".into(),
            payload: vec![0xff, 0xff],
        };
        let result = UsersProjection.apply(&event, &state);
        assert!(result.is_err());
    }

    #[test]
    fn encode_key_is_big_endian() {
        let key = encode_key(42);
        assert_eq!(key.len(), 8);
        assert_eq!(key, 42u64.to_be_bytes().to_vec());
    }

    #[test]
    fn query_by_user_id_lookup() {
        let state = ProjectionState::new();
        let proj = UsersProjection;
        // The apply path overrides user_id with commit_seq, so insert via events.
        for seq in 1..=3u64 {
            let r = UserRecord {
                user_id: seq, username: format!("u{seq}").into(), handle: None, color: "blue".into(),
                password_hash: "h".into(), is_registered: true, is_active: seq != 2,
                created_at_micros: 1, last_seen_micros: 1,
                profile_picture: None, username_font: None, bio: None, status_message: None,
            };
            proj.apply(&DurableEvent { commit_seq: seq, stream_id: "users".into(), event_type: "user_registered".into(), payload: encode_record(&r) }, &state).unwrap();
        }
        // commit_seq 1 -> user_id 1, seq 2 -> user_id 2, seq 3 -> user_id 3
        let one = proj.query(&state, &UsersFilter { user_id: Some(1), ..Default::default() }).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].username, "u1");

        let active = proj.query(&state, &UsersFilter { is_active: Some(true), ..Default::default() }).unwrap();
        assert_eq!(active.len(), 2);
        assert!(active.iter().all(|u| u.is_active));
    }

    #[test]
    fn query_limit_truncates() {
        let state = ProjectionState::new();
        let proj = UsersProjection;
        for seq in 1..=5u64 {
            let r = UserRecord {
                user_id: seq, username: format!("u{seq}").into(), handle: None, color: "blue".into(),
                password_hash: "h".into(), is_registered: true, is_active: true,
                created_at_micros: 1, last_seen_micros: 1,
                profile_picture: None, username_font: None, bio: None, status_message: None,
            };
            proj.apply(&DurableEvent { commit_seq: seq, stream_id: "users".into(), event_type: "user_registered".into(), payload: encode_record(&r) }, &state).unwrap();
        }
        let results = proj.query(&state, &UsersFilter { limit: Some(2), ..Default::default() }).unwrap();
        assert_eq!(results.len(), 2);
    }

    #[test]
    fn preflight_admits_no_new_name_equal_to_another_handle_but_replays_old_duplicates() {
        use crate::format::record::RecordKind;
        use crate::sequencer::types::EventToWrite;
        let user = |username: &str, handle: Option<&str>| UserRecord {
            user_id: 0,
            username: username.into(),
            handle: handle.map(String::from),
            color: "blue".into(),
            password_hash: "hash".into(),
            is_registered: true,
            is_active: true,
            created_at_micros: 1_000_000,
            last_seen_micros: 1_000_000,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };
        let write = |event_type: &str, record: &UserRecord| EventToWrite {
            stream_id: "users".into(),
            event_type: event_type.into(),
            stream_kind: 6,
            record_kind: RecordKind::Event,
            plaintext: encode_record(record),
        };
        // Two stored accounts already share a handle: replay applies both.
        let state = ProjectionState::new();
        for (seq, record) in [(1, user("ronin", Some("ronin"))), (2, user("ronin-old", Some("ronin")))] {
            UsersProjection.apply(&DurableEvent {
                commit_seq: seq, stream_id: "users".into(), event_type: "user_registered".into(),
                payload: encode_record(&record),
            }, &state).unwrap();
        }
        assert_eq!(UsersProjection.query(&state, &UsersFilter::default()).unwrap().len(), 2);

        let taken = |result: Result<()>, reason: &str| match result {
            Err(crate::error::WabiError::Validation { command, reason: got }) => {
                assert_eq!(command, "user_identity");
                assert_eq!(got, reason);
            }
            other => panic!("expected {reason:?}, got {other:?}"),
        };
        // A new handle equal to another account's username or handle.
        taken(preflight_command(&[write("user_registered", &user("ronin-2", Some("Ronin")))], &state), "handle is already taken");
        taken(preflight_command(&[write("user_registered", &user("someone", Some("ronin-old")))], &state), "handle is already taken");
        // A new or renamed username equal to another account's handle.
        let mut other = user("alice", Some("ali"));
        other.user_id = 3;
        UsersProjection.apply(&DurableEvent {
            commit_seq: 3, stream_id: "users".into(), event_type: "user_registered".into(),
            payload: encode_record(&other),
        }, &state).unwrap();
        taken(preflight_command(&[write("user_registered", &user("ALI", None))], &state), "username is already taken");
        let mut rename = user("Ali", None);
        rename.user_id = 1;
        taken(preflight_command(&[write("user_updated", &rename)], &state), "username is already taken");
        // Within one batch, a later registration sees an earlier one's handle.
        taken(preflight_command(&[
            write("user_registered", &user("bea", Some("bee"))),
            write("user_registered", &user("bee", None)),
        ], &state), "username is already taken");

        // Allowed: an account takes its own handle as its name, and fresh names pass.
        let mut own = user("Ali", None);
        own.user_id = 3;
        preflight_command(&[write("user_updated", &own)], &state).unwrap();
        preflight_command(&[write("user_registered", &user("carol", Some("carol")))], &state).unwrap();
        preflight_command(&[write("user_registered", &user("guest", None))], &state).unwrap();
    }

    fn identity_fixtures() -> (
        impl Fn(&str, Option<&str>) -> UserRecord,
        impl Fn(&str, &UserRecord) -> crate::sequencer::types::EventToWrite,
    ) {
        use crate::format::record::RecordKind;
        let user = |username: &str, handle: Option<&str>| UserRecord {
            user_id: 0,
            username: username.into(),
            handle: handle.map(String::from),
            color: "blue".into(),
            password_hash: "hash".into(),
            is_registered: true,
            is_active: true,
            created_at_micros: 1_000_000,
            last_seen_micros: 1_000_000,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };
        let write = |event_type: &str, record: &UserRecord| crate::sequencer::types::EventToWrite {
            stream_id: "users".into(),
            event_type: event_type.into(),
            stream_kind: 6,
            record_kind: RecordKind::Event,
            plaintext: encode_record(record),
        };
        (user, write)
    }

    fn stored(state: &ProjectionState, seq: u64, record: &UserRecord) {
        UsersProjection.apply(&DurableEvent {
            commit_seq: seq, stream_id: "users".into(), event_type: "user_registered".into(),
            payload: encode_record(record),
        }, state).unwrap();
    }

    fn refused(result: Result<()>) {
        match result {
            Err(crate::error::WabiError::Validation { command, reason }) => {
                assert_eq!(command, "user_identity");
                assert!(reason == "username is already taken" || reason == "handle is already taken", "{reason}");
            }
            other => panic!("expected a name clash refusal, got {other:?}"),
        }
    }

    #[test]
    fn preflight_refuses_a_lookalike_but_replays_stored_lookalikes() {
        let (user, write) = identity_fixtures();
        let state = ProjectionState::new();
        assert!(state.lookalike_names_refused(), "strict until something sets it");
        // Stored look-alikes (written before this rule) still replay.
        stored(&state, 1, &user("ronin", Some("ronin")));
        stored(&state, 2, &user("r\u{043e}nin", None));
        stored(&state, 3, &user("Iris", Some("iris")));
        assert_eq!(UsersProjection.query(&state, &UsersFilter::default()).unwrap().len(), 3);

        refused(preflight_command(&[write("user_registered", &user("\u{ff52}\u{ff4f}\u{ff4e}\u{ff49}\u{ff4e}", None))], &state));
        refused(preflight_command(&[write("user_registered", &user("lris", None))], &state));
        refused(preflight_command(&[write("user_registered", &user("bob", Some("r0nin")))], &state));
        let mut rename = user("r0nin", None);
        rename.user_id = 3;
        refused(preflight_command(&[write("user_updated", &rename)], &state));
        // A no-op write of a stored look-alike (password change, profile save).
        let mut same = user("r\u{043e}nin", None);
        same.user_id = 2;
        preflight_command(&[write("user_updated", &same)], &state).unwrap();
        // Names that look different pass.
        preflight_command(&[write("user_registered", &user("roman", None))], &state).unwrap();
        preflight_command(&[write("user_registered", &user("Irma", None))], &state).unwrap();

        // With the check relaxed, look-alikes pass but exact copies do not.
        state.set_lookalike_names_refused(false);
        preflight_command(&[write("user_registered", &user("r0nin", None))], &state).unwrap();
        refused(preflight_command(&[write("user_registered", &user("RONIN", None))], &state));
        refused(preflight_command(&[write("user_registered", &user("\u{ff52}\u{ff4f}\u{ff4e}\u{ff49}\u{ff4e}", None))], &state));
    }

    #[test]
    fn preflight_checks_a_case_only_rename_that_makes_a_lookalike() {
        let (user, write) = identity_fixtures();
        let state = ProjectionState::new();
        stored(&state, 1, &user("lena", None));
        stored(&state, 2, &user("iena", None));
        // Capital I is drawn like small l: "Iena" looks like "lena".
        let mut rename = user("Iena", None);
        rename.user_id = 2;
        refused(preflight_command(&[write("user_updated", &rename)], &state));
        // A re-save of the exact stored name and a credential-only patch pass.
        let mut same = user("iena", None);
        same.user_id = 2;
        preflight_command(&[write("user_updated", &same)], &state).unwrap();
        let mut credential_only = user("", None);
        credential_only.user_id = 2;
        preflight_command(&[write("user_updated", &credential_only)], &state).unwrap();
        // A case change that looks like nobody else still passes.
        stored(&state, 3, &user("mara", None));
        let mut recased = user("MARA", None);
        recased.user_id = 3;
        preflight_command(&[write("user_updated", &recased)], &state).unwrap();
    }

    #[test]
    fn service_bot_name_is_not_blocked_by_a_member_lookalike() {
        let (user, write) = identity_fixtures();
        let state = ProjectionState::new();
        stored(&state, 1, &user("hermes-b0t", Some("hermes-b0t")));
        preflight_command(&[write("user_registered", &user(SERVICE_BOT_NAME, Some(SERVICE_BOT_NAME)))], &state).unwrap();
        let mut bot = user(SERVICE_BOT_NAME, Some(SERVICE_BOT_NAME));
        bot.user_id = 2;
        stored(&state, 2, &bot);
        refused(preflight_command(&[write("user_registered", &user("Hermes-Bot", None))], &state));
    }

    #[test]
    fn relaxed_still_protects_the_owner_and_the_service_bot() {
        let (user, write) = identity_fixtures();
        let state = ProjectionState::new();
        stored(&state, 1, &user("Ronin", Some("captain")));
        let mut bot = user(SERVICE_BOT_NAME, None);
        bot.user_id = 2;
        stored(&state, 2, &bot);
        stored(&state, 3, &user("alice", None));
        let owner = serde_json::to_vec(&crate::projections::owner::OwnerRecord { owner_user_id: 1 }).unwrap();
        state.insert("server_meta", crate::projections::owner::OWNER_KEY.to_vec(), owner, 4);
        state.set_lookalike_names_refused(false);
        for name in [
            "r0nin", "R\u{043e}NIN", "c\u{0430}ptain", "hermes-b0t", "RONIN", "RONlN", "RON1N", "Ron1n", "ron|n",
            "roni\u{0307}n", "Ro\u{0274}in", "CAPTA1N",
        ] {
            refused(preflight_command(&[write("user_registered", &user(name, None))], &state));
            refused(preflight_command(&[write("user_registered", &user("free name", Some(name)))], &state));
            let mut rename = user(name, None);
            rename.user_id = 3;
            refused(preflight_command(&[write("user_updated", &rename)], &state));
        }
        preflight_command(&[write("user_registered", &user("a1ice", None))], &state).unwrap();
        // Two people: i and l differ except in capitals.
        assert_eq!(NameRule { refuse_lookalikes: true, owner: Some(1) }.clash("iena", 1, "lena", "lena"), None);
        let mut own = user("R0nin", None);
        own.user_id = 1;
        preflight_command(&[write("user_updated", &own)], &state).unwrap();
    }

    #[test]
    fn groups_existing_lookalike_accounts() {
        let accounts = [
            (1, "ronin", None), (2, "r\u{043e}nin", None), (3, "alice", None), (4, "ali", Some("ali")),
            (5, "Iris", None), (6, "lris", None), (9, "bob", Some("r0nin")), (8, "Bea  Two", None), (7, "bea two", None),
        ];
        assert_eq!(group_name_clashes(accounts, None), vec![vec![1, 2, 9], vec![5, 6], vec![7, 8]]);
        assert!(group_name_clashes([(1, "ronin", Some("ronin")), (2, "alice", None)], None).is_empty());
        let near = [(1, "ronin", None), (2, "RON1N", None), (3, "lena", None), (4, "iena", None)];
        assert!(group_name_clashes(near, None).is_empty());
        assert_eq!(group_name_clashes(near, Some(1)), vec![vec![1, 2]]);
        // The same answer as the check for a new name, pair by pair.
        for (a, name, handle) in accounts {
            for (b, other, other_handle) in accounts.iter().copied().filter(|(b, ..)| *b != a) {
                let clash = [Some(name), handle].into_iter().flatten().any(|x| {
                    [Some(other), other_handle].into_iter().flatten().any(|y| names_clash(x, y, true).is_some())
                });
                assert_eq!(!group_name_clashes([(a, name, handle), (b, other, other_handle)], None).is_empty(), clash, "{name} {other}");
            }
        }
    }

    #[test]
    fn flags_that_are_one_picture_are_one_name() {
        let flag = |code: &str| code.bytes().map(|b| char::from_u32(FLAG_A + u32::from(b - b'A')).unwrap()).collect::<String>();
        let clash = |a: &str, b: &str| names_clash(&format!("mara {}", flag(a)), &format!("mara {}", flag(b)), true);
        for (a, b) in [("US", "UM"), ("UM", "US"), ("NO", "SJ"), ("SJ", "BV"), ("FR", "MF"), ("CP", "MF"), ("AU", "HM"), ("ES", "EA"), ("IO", "DG"), ("RO", "TD"), ("ID", "MC")] {
            assert_eq!(clash(a, b), Some(Clash::LookAlike), "{a} {b}");
            assert_eq!(names_clash(&flag(a), &flag(b), false), None, "relaxed, only copies clash");
        }
        for (a, b) in [("US", "LR"), ("NO", "IS"), ("FR", "NL"), ("AU", "NZ"), ("ID", "PL"), ("RO", "MD"), ("MU", "SU")] {
            assert_eq!(clash(a, b), None, "{a} {b}");
        }
        // Two letters are one flag from the left: this is SU MU, not S UM U.
        assert_eq!(names_clash(&flag("SUMU"), &flag("SUSU"), true), None);
        assert_eq!(names_clash(&flag("DEUM"), &flag("DEUS"), true), Some(Clash::LookAlike));

        // Two people who have such names already keep them, sign in and change their password.
        let (user, write) = identity_fixtures();
        let state = ProjectionState::new();
        let (first, second) = (format!("mara {}", flag("US")), format!("mara {}", flag("UM")));
        stored(&state, 1, &user(&first, None));
        stored(&state, 2, &user(&second, None));
        let mut same = user(&second, None);
        same.user_id = 2;
        preflight_command(&[write("user_updated", &same)], &state).unwrap();
        refused(preflight_command(&[write("user_registered", &user(&second, None))], &state));
        stored(&state, 3, &user(&format!("milo {}", flag("NO")), None));
        refused(preflight_command(&[write("user_registered", &user(&format!("milo {}", flag("SJ")), None))], &state));
    }

    #[test]
    fn name_clash_keys() {
        assert_eq!(names_clash("ronin", "RONIN", true), Some(Clash::Exact));
        assert_eq!(names_clash("\u{ff52}\u{ff4f}\u{ff4e}\u{ff49}\u{ff4e}", "ronin", false), Some(Clash::Exact));
        assert_eq!(names_clash("R\u{043e}NIN", "ronin", true), Some(Clash::LookAlike));
        assert_eq!(names_clash("lris", "Iris", true), Some(Clash::LookAlike));
        assert_eq!(names_clash("r0nin", "ronin", true), Some(Clash::LookAlike));
        assert_eq!(names_clash("r0nin", "ronin", false), None);
        assert_eq!(names_clash("ali\u{0307}ce", "alice", true), Some(Clash::LookAlike));
        assert_eq!(names_clash("a\u{029F}ice", "ALICE", true), Some(Clash::LookAlike));
        // A dot that makes another letter, and an accent, stay different.
        assert_eq!(names_clash("zo\u{0307}e", "zoe", true), None);
        assert_eq!(names_clash("Jos\u{00E9}", "Jose", true), None);
        // Nothing drawn tells these apart.
        for (a, b) in [("Bea  Two", "Bea Two"), ("Bea\u{00A0}\u{2003}Two", "bea two"), ("Rosa \u{2764}\u{FE0F}", "Rosa \u{2764}")] {
            assert_eq!(names_clash(a, b, false), Some(Clash::Exact), "{a:?} vs {b:?}");
        }
        // Many devices draw every family alike, and these flags as a black flag.
        let family = "Rosa \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F466}";
        let england = "Rosa \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
        for (a, b) in [(family, "Rosa \u{1F46A}"), (family, "Rosa \u{1F469}\u{200D}\u{1F467}"), (england, "Rosa \u{1F3F4}")] {
            assert_eq!(names_clash(a, b, true), Some(Clash::LookAlike), "{a:?} vs {b:?}");
            assert_eq!(names_clash(a, b, false), None, "{a:?} vs {b:?}");
        }
        for (a, b) in [("Rosa \u{1F468}", "Rosa \u{1F469}"), (family, "Rosa \u{1F468}"), ("BeaTwo", "Bea Two")] {
            assert_eq!(names_clash(a, b, true), None, "{a:?} vs {b:?}");
        }
        for (a, b) in [("ronin2", "ronin"), ("Irma", "Iris"), ("roman", "ronin"), ("Bea Two", "bea")] {
            assert_eq!(names_clash(a, b, true), None, "{a} vs {b}");
        }
    }
}
