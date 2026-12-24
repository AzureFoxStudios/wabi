//! Signed file links, and the owner's two settings for `/uploads/<name>`.
//!
//! While "files open from a plain link" is on (it is until the owner turns it
//! off) nothing is refused here. While it is off a file opens for a signed-in
//! account or bot, for whoever holds a signed link that still counts, and for
//! everyone if it is one of the server's own public pictures.
//!
//! A signed link says who asked for it, on which sign-in, from when and until
//! when. It opens its one file for whoever holds it, so it is a key: it is
//! never logged or stored. It ends with that sign-in, with a ban, with a
//! password change and with every other cut-off of the account, because each
//! use asks the same list a sign-in token is checked against. It gives nothing
//! its account does not have: any signed-in account that knows a file's name
//! can open the file. Room membership is not checked, with or without a link.

use std::{
    path::PathBuf,
    sync::atomic::{AtomicI64, AtomicU64, AtomicU8, Ordering},
};

use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::{
    auth_extractor::AuthUser,
    sidecar_store::{SidecarError, SidecarStore},
    state::{AppState, RevocationStore},
};

pub const FILE: &str = "upload_links.json";
pub const LINK_HOURS_MIN: u64 = 1;
pub const LINK_HOURS_MAX: u64 = 168;
pub const LINK_HOURS_DEFAULT: u64 = 12;
/// A guest's sign-in lasts a day, and so does the longest link of one.
pub const GUEST_LINK_SECONDS_MAX: i64 = 24 * 3600;
/// What holds while the settings file cannot be read: the strict side.
pub const UNREADABLE_PLAIN_LINKS: bool = false;
/// A link may seem to last this much longer than the setting, for a server
/// clock that was set back a little after the link was made. A link that ran
/// out gets nothing.
const CLOCK_SLACK_SECONDS: i64 = 60;

// ── The two settings ────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldState {
    Ok,
    /// The file reads, this value in it does not: its strict side holds.
    Malformed,
    /// The file does not read: the strict side holds for both.
    Unreadable,
}

impl FieldState {
    pub fn word(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Malformed => "malformed",
            Self::Unreadable => "unreadable",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UploadLinkPolicy {
    pub plain_links_work: bool,
    /// The longest a link lasts.
    pub link_seconds: i64,
    pub plain_state: FieldState,
    pub hours_state: FieldState,
}

impl UploadLinkPolicy {
    fn unreadable() -> Self {
        Self {
            plain_links_work: UNREADABLE_PLAIN_LINKS,
            link_seconds: LINK_HOURS_MIN as i64 * 3600,
            plain_state: FieldState::Unreadable,
            hours_state: FieldState::Unreadable,
        }
    }

    fn of(saved: &Map<String, Value>) -> Self {
        let (plain_links_work, plain_state) = match saved.get("plainLinksWork") {
            None => (true, FieldState::Ok),
            Some(Value::Bool(on)) => (*on, FieldState::Ok),
            Some(_) => (false, FieldState::Malformed),
        };
        let (hours, hours_state) = match saved.get("linkHours") {
            None => (LINK_HOURS_DEFAULT, FieldState::Ok),
            Some(value) => match value.as_u64().filter(|hours| (LINK_HOURS_MIN..=LINK_HOURS_MAX).contains(hours)) {
                Some(hours) => (hours, FieldState::Ok),
                None => (LINK_HOURS_MIN, FieldState::Malformed),
            },
        };
        Self { plain_links_work, link_seconds: hours as i64 * 3600, plain_state, hours_state }
    }

    pub fn link_hours(&self) -> u64 {
        self.link_seconds as u64 / 3600
    }

    pub fn worst_state(&self) -> FieldState {
        [FieldState::Unreadable, FieldState::Malformed]
            .into_iter()
            .find(|state| [self.plain_state, self.hours_state].contains(state))
            .unwrap_or(FieldState::Ok)
    }
}

/// The whole file, so that what a newer version adds survives a save here.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
struct Saved(Map<String, Value>);

pub struct UploadLinkSettings {
    store: SidecarStore<Saved>,
    /// A file that is waited for counts as one that cannot be read.
    seen: Option<std::sync::Arc<crate::seen_files::SeenFiles>>,
    /// One save at a time, from judging what it changes to the disk.
    pub(crate) saving: tokio::sync::Mutex<()>,
    said: AtomicU8,
    plain_requests: AtomicU64,
    last_plain_request: AtomicI64,
    counting_since: i64,
}

impl UploadLinkSettings {
    pub fn open(data_dir: &str, seen: Option<std::sync::Arc<crate::seen_files::SeenFiles>>) -> Self {
        let settings = Self {
            store: SidecarStore::open(data_dir, FILE),
            seen,
            saving: Default::default(),
            said: AtomicU8::new(0),
            plain_requests: AtomicU64::new(0),
            last_plain_request: AtomicI64::new(0),
            counting_since: chrono::Utc::now().timestamp(),
        };
        settings.policy();
        settings
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.store.is_damaged()
    }

    /// What holds now. Reads memory only.
    pub fn policy(&self) -> UploadLinkPolicy {
        let policy = match self.store.get() {
            Ok(saved) if !self.seen.as_ref().is_some_and(|seen| seen.waits_for(FILE)) => UploadLinkPolicy::of(&saved.0),
            _ => UploadLinkPolicy::unreadable(),
        };
        if let Some(problem) = self.changed(policy) {
            if problem {
                tracing::error!(
                    plain_links = policy.plain_state.word(), link_hours = policy.hours_state.word(),
                    "{FILE} is damaged: plain file links are {}, and a file link lasts at most {} hours, until the owner saves the setting again in Admin › Storage",
                    if policy.plain_links_work { "accepted" } else { "REFUSED" }, policy.link_hours(),
                );
            } else {
                tracing::info!("{FILE} can be read again");
            }
        }
        policy
    }

    /// Said once for each change: `Some(true)` for damage, `Some(false)` when
    /// it is over.
    fn changed(&self, policy: UploadLinkPolicy) -> Option<bool> {
        let now = 1 + policy.plain_state as u8 + 3 * policy.hours_state as u8;
        match self.said.swap(now, Ordering::Relaxed) {
            before if before == now => None,
            _ if now != 1 => Some(true),
            0 => None,
            _ => Some(false),
        }
    }

    /// The saved file with who changed it, for the admin screen.
    pub(crate) fn changed_by(&self) -> (Value, Value) {
        let saved = self.store.get().unwrap_or_default();
        let of = |field: &str| saved.0.get(field).cloned().unwrap_or(Value::Null);
        (of("changedBy"), of("changedAt"))
    }

    /// Save both settings. A damaged file is kept beside the new one, so the
    /// owner can always put this right from the app.
    pub fn save(&self, plain_links_work: bool, link_hours: u64, actor: i64) -> Result<(), SidecarError> {
        self.store.update_or_replace(|saved| {
            saved.0.insert("plainLinksWork".into(), json!(plain_links_work));
            saved.0.insert("linkHours".into(), json!(link_hours));
            saved.0.insert("changedBy".into(), json!(actor));
            saved.0.insert("changedAt".into(), json!(chrono::Utc::now().to_rfc3339()));
        })?;
        self.policy();
        Ok(())
    }

    fn count_plain_request(&self) {
        self.plain_requests.fetch_add(1, Ordering::Relaxed);
        self.last_plain_request.store(chrono::Utc::now().timestamp(), Ordering::Relaxed);
    }

    /// (requests from a plain link since the start, when the last one was,
    /// since when they are counted), in unix seconds. Only in memory, and
    /// without a name or an address.
    pub fn plain_requests(&self) -> (u64, Option<i64>, i64) {
        let last = self.last_plain_request.load(Ordering::Relaxed);
        (self.plain_requests.load(Ordering::Relaxed), (last > 0).then_some(last), self.counting_since)
    }
}

// ── Signing ─────────────────────────────────────────────────────────────────

/// Who a link belongs to and how long it counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    pub user_id: i64,
    pub sign_in: String,
    /// Counts as made at this time (unix seconds) when a cut-off is asked.
    pub issued_at: i64,
    pub expires_at: i64,
}

fn signature(jwt_secret: &str, name: &str, link: &Link) -> Hmac<sha2::Sha256> {
    let mut key = Hmac::<sha2::Sha256>::new_from_slice(jwt_secret.as_bytes()).expect("HMAC takes a key of any size");
    key.update(b"wabi upload link key v1");
    let key = key.finalize().into_bytes();
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(&key).expect("HMAC takes a key of any size");
    let Link { user_id, sign_in, issued_at, expires_at } = link;
    // A name holds no line break and a sign-in only [0-9a-f-], so no two
    // different links have the same text.
    mac.update(format!("wabi-upload-link|1|{user_id}|{sign_in}|{issued_at}|{expires_at}|{name}").as_bytes());
    mac
}

impl Link {
    /// The address that opens `name`.
    pub fn address(&self, jwt_secret: &str, name: &str) -> String {
        let signed = hex::encode(signature(jwt_secret, name, self).finalize().into_bytes());
        format!(
            "/uploads/{}?lk=1&le={}&lu={}&lsi={}&li={}&ls={signed}",
            urlencoding::encode(name), self.expires_at, self.user_id, self.sign_in, self.issued_at,
        )
    }

    /// Read a link from an address's query and check its signature. `None` for
    /// anything that is not exactly a link this server signed for this file.
    fn read(jwt_secret: &str, name: &str, query: &str) -> Option<Self> {
        let mut parts = std::collections::HashMap::new();
        for part in query.split('&') {
            let (key, value) = part.split_once('=')?;
            // Anything added is not part of a link: with it, what takes the
            // signed part off an address might leave some behind.
            if !["lk", "le", "lu", "lsi", "li", "ls"].contains(&key) || parts.insert(key, value).is_some() {
                return None;
            }
        }
        let number = |key: &str| {
            let text = *parts.get(key)?;
            text.parse::<i64>().ok().filter(|number| *number >= 0 && number.to_string() == text)
        };
        if parts.get("lk") != Some(&"1") {
            return None;
        }
        let link = Self {
            user_id: number("lu")?,
            sign_in: (*parts.get("lsi")?).to_owned(),
            issued_at: number("li")?,
            expires_at: number("le")?,
        };
        // Also refuses what could not have been signed: the id is the first
        // half of a token id.
        RevocationStore::sign_in_of(&link.token_id())?;
        let signed = hex::decode(parts.get("ls")?).ok()?;
        signature(jwt_secret, name, &link).verify_slice(&signed).is_ok().then_some(link)
    }

    /// The id under which the list of ended sign-ins judges this link.
    fn token_id(&self) -> String {
        format!("{}.link", self.sign_in)
    }

    fn in_time(&self, now: i64, max_life_seconds: i64) -> bool {
        (0..=max_life_seconds + CLOCK_SLACK_SECONDS).contains(&(self.expires_at - now))
    }

    /// Whether the account and the sign-in behind the link still count. Any
    /// read error is a no.
    async fn holder_counts(&self, state: &AppState) -> bool {
        if state.is_token_revoked(&self.token_id(), self.user_id, self.issued_at).await
            || crate::auth_extractor::ensure_human_principal(state, self.user_id).await.is_err()
        {
            return false;
        }
        match state.get_blacklist().await {
            Some(blacklist) => blacklist.is_user_banned(self.user_id).await.is_none(),
            None => false,
        }
    }
}

/// The longest life of this person's links.
pub fn life_seconds(policy: &UploadLinkPolicy, is_guest: bool) -> i64 {
    if is_guest { policy.link_seconds.min(GUEST_LINK_SECONDS_MAX) } else { policy.link_seconds }
}

/// The link this sign-in gets at `now`. All links of one half of the lifetime
/// run out together and are equal, so an app that asks again gets the same
/// address and shows the picture it already has. A link has between half the
/// lifetime and all of it left. `None` for a token from before sign-ins had an
/// id: the app refreshes it.
/// `sign_out_cutoff` comes from the sign-in that was just checked and is still held.
pub fn link_for(auth: &AuthUser, sign_out_cutoff: u64, life_seconds: i64, now: i64) -> Option<Link> {
    let sign_in = RevocationStore::sign_in_of(&auth.jti)?.to_owned();
    let window = life_seconds / 2;
    let start = now.div_euclid(window) * window;
    Some(Link {
        user_id: auth.user_id,
        sign_in,
        issued_at: start.max(sign_out_cutoff as i64),
        expires_at: start + 2 * window,
    })
}

/// A name `/uploads/<name>` could serve. The app applies the same rule.
pub fn is_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.contains("..")
        && !name.chars().any(|c| matches!(c, '/' | '\\' | '?' | '#') || c.is_control())
}

// ── Opening ─────────────────────────────────────────────────────────────────

/// Decide whether a request for a file may go on. It says nothing about the
/// file: a stranger gets the same answer whether it exists or not.
pub async fn admit(
    state: &AppState,
    auth: Option<&AuthUser>,
    name: &str,
    query: Option<&str>,
    counted: bool,
) -> Result<(), Response> {
    let policy = state.upload_links.policy();
    let query = query.unwrap_or("");
    if policy.plain_links_work {
        // Counts what would be refused if the owner turned this off. `lk=0` is
        // how an updated app marks an address it shows while it has no link yet.
        if counted
            && auth.is_none()
            && query != "lk=0"
            && Link::read(&state.config.jwt_secret, name, query).is_none()
            && !is_public_picture(state, name).await
        {
            state.upload_links.count_plain_request();
        }
        return Ok(());
    }
    if auth.is_some() {
        return Ok(());
    }
    if let Some(link) = Link::read(&state.config.jwt_secret, name, query) {
        if link.in_time(chrono::Utc::now().timestamp(), policy.link_seconds) && link.holder_counts(state).await {
            return Ok(());
        }
    }
    if is_public_picture(state, name).await {
        return Ok(());
    }
    Err((
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Bearer"), (header::CACHE_CONTROL, "no-store")],
        "Sign in to open this file",
    )
        .into_response())
}

/// The server's icon and banner, which its sign-in page shows, and the
/// Reference Desk pictures while the desk is shown before sign-in. None when
/// the file that names them cannot be read.
async fn is_public_picture(state: &AppState, name: &str) -> bool {
    let path = PathBuf::from(&state.config.data_dir).join("admin_policies.json");
    let Ok(bytes) = tokio::fs::read(path).await else { return false };
    let Ok(policies) = serde_json::from_slice::<Value>(&bytes) else { return false };
    let pictures = &policies["frontend_app_metadata"];
    let is = |field: &str| {
        pictures[field].as_str().and_then(crate::upload_uses::upload_name).is_some_and(|public| public == name)
    };
    is("iconUrl") || is("bannerUrl")
        || ((is("deskBackgroundUrl") || is("deskStillUrl")) && state.desk_shown_before_sign_in().await)
}

/// What the request log may hold of an address: the path. The query of a file
/// address is a key.
pub fn log_uri(uri: &Uri) -> &str {
    uri.path()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link() -> Link {
        Link { user_id: 7, sign_in: "0a1b-2c".into(), issued_at: 1_000, expires_at: 5_000 }
    }

    fn query(address: &str) -> &str {
        address.split_once('?').unwrap().1
    }

    #[test]
    fn a_link_opens_its_own_file_and_nothing_that_was_changed_does() {
        let address = link().address("secret", "a.png");
        let good = query(&address);
        assert!(address.starts_with("/uploads/a.png?lk=1&"));
        assert_eq!(Link::read("secret", "a.png", good), Some(link()));
        assert_eq!(Link::read("secret", "b.png", good), None, "another file");
        assert_eq!(Link::read("other", "a.png", good), None, "another server");
        for (from, to) in [
            ("lu=7", "lu=8"), ("lu=7", "lu=07"), ("lu=7", "lu=+7"), ("lsi=0a1b-2c", "lsi=0a1b-2d"), ("lsi=0a1b-2c", "lsi="),
            ("li=1000", "li=1001"), ("le=5000", "le=5001"), ("le=5000", "le=-1"), ("lk=1", "lk=0"), ("lk=1&", ""), ("lk=1", "lk=1&lk=1"),
        ] {
            let changed = good.replacen(from, to, 1);
            assert_ne!(changed, good, "{from}");
            assert_eq!(Link::read("secret", "a.png", &changed), None, "{changed}");
        }
        // Every single character of the signature counts.
        let at = good.find("ls=").unwrap() + 3;
        for index in at..good.len() {
            let mut changed = good.as_bytes().to_vec();
            changed[index] = if changed[index] == b'0' { b'1' } else { b'0' };
            assert_eq!(Link::read("secret", "a.png", std::str::from_utf8(&changed).unwrap()), None);
        }
        for bad in ["", "lk=1", "lk=0", "v=2", &good[..good.len() - 1], &format!("{good}0"), "lk=1&ls"] {
            assert_eq!(Link::read("secret", "a.png", bad), None, "{bad}");
        }
    }

    #[test]
    fn a_name_that_is_no_plain_word_still_gets_a_working_address() {
        let address = link().address("secret", "ภาพ 1.png");
        assert!(address.is_ascii() && !address.contains(' '), "{address}");
        assert_eq!(Link::read("secret", "ภาพ 1.png", query(&address)), Some(link()));
    }

    #[test]
    fn a_signature_made_for_something_else_does_not_open_a_file() {
        // The Lore download signature: the same secret, used directly.
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(b"secret").unwrap();
        mac.update(b"wabi-upload-link|1|7|0a1b-2c|1000|5000|a.png");
        let foreign = hex::encode(mac.finalize().into_bytes());
        assert_eq!(Link::read("secret", "a.png", &format!("lk=1&le=5000&lu=7&lsi=0a1b-2c&li=1000&ls={foreign}")), None);
    }

    #[test]
    fn a_link_counts_until_its_last_second_and_never_longer_than_the_setting() {
        let link = link();
        assert!(link.in_time(5_000, 3600) && !link.in_time(5_001, 3600), "no grace after the end");
        assert!(link.in_time(5_000 - 3600, 3600));
        assert!(link.in_time(5_000 - 3600 - CLOCK_SLACK_SECONDS, 3600), "a clock set back a little");
        assert!(!link.in_time(5_000 - 3601 - CLOCK_SLACK_SECONDS, 3600));
    }

    #[test]
    fn the_log_holds_no_query() {
        assert_eq!(log_uri(&"/uploads/a.png?ls=ab".parse().unwrap()), "/uploads/a.png");
        assert_eq!(log_uri(&"https://chat.example/uploads/a.png?ls=ab".parse().unwrap()), "/uploads/a.png");
    }

    #[test]
    fn each_setting_is_judged_alone() {
        let of = |value: Value| UploadLinkPolicy::of(value.as_object().unwrap());
        let policy = |plain_links_work, hours: i64, plain_state, hours_state| UploadLinkPolicy {
            plain_links_work, link_seconds: hours * 3600, plain_state, hours_state,
        };
        use FieldState::{Malformed, Ok};
        assert_eq!(of(json!({})), policy(true, 12, Ok, Ok));
        assert_eq!(of(json!({"plainLinksWork": false, "linkHours": 168})), policy(false, 168, Ok, Ok));
        assert_eq!(of(json!({"linkHours": "x"})), policy(true, 1, Ok, Malformed));
        assert_eq!(of(json!({"plainLinksWork": "yes"})), policy(false, 12, Malformed, Ok));
        for hours in [json!(0), json!(169), json!(2.5), json!(-1), Value::Null] {
            assert_eq!(of(json!({"linkHours": hours})).hours_state, Malformed, "{hours}");
        }
    }

    #[test]
    fn damage_is_said_once_for_each_change() {
        let dir = tempfile::tempdir().unwrap();
        let settings = UploadLinkSettings::open(dir.path().to_str().unwrap(), None);
        let ok = settings.policy();
        assert_eq!(settings.changed(ok), None);
        assert_eq!(settings.changed(UploadLinkPolicy::unreadable()), Some(true));
        assert_eq!(settings.changed(UploadLinkPolicy::unreadable()), None);
        assert_eq!(settings.changed(UploadLinkPolicy { hours_state: FieldState::Malformed, ..ok }), Some(true));
        assert_eq!(settings.changed(ok), Some(false));
        assert_eq!(settings.changed(ok), None);
    }
}
