//! Web Push subscription store + VAPID key management.
//!
//! Persists under `<data_dir>/web_push.json` (subscriptions + VAPID keys).
//! Payload policy: metadata-friendly; callers choose title/body.

use base64::{engine::general_purpose::{URL_SAFE_NO_PAD, STANDARD}, Engine as _};
use p256::ecdsa::SigningKey;
use p256::pkcs8::{EncodePrivateKey, LineEnding};
use p256::PublicKey;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionRecord {
    pub user_id: i64,
    pub device_id: String,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub platform: String,
    pub user_agent: Option<String>,
    pub updated_at_ms: i64,
    /// The `jti` of the sign-in session that registered this device. Empty on
    /// records written before sessions were recorded (legacy). Push stops for
    /// the device once that session is signed out (`deliverable_subscriptions`).
    #[serde(default)]
    pub session_jti: String,
    /// The `iat` (unix seconds) of that session; 0 on legacy records.
    #[serde(default)]
    pub session_iat: i64,
}

/// Account-level switches: which kinds of event may push to this account's
/// devices at all.
///
/// Server channels have no account-level switch: they are gated solely by the
/// per-channel opt-in list in `push_channels` (see below), so `direct_messages`
/// and `calls` act only on their own kinds — a DM follows this switch and
/// ignores the channel list, a call rings from `calls` alone (a missed call is
/// the whole point of push). Anything broader, such as mentions in shared
/// channels or followed-channel activity, is opt-in and is added here only
/// together with the dispatcher that honours it, so no toggle ever exists
/// without working behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPreferences {
    #[serde(default = "enabled")]
    pub direct_messages: bool,
    #[serde(default = "enabled")]
    pub calls: bool,
    /// Asked to a meeting, one moved or cancelled, and ten minutes before.
    #[serde(default = "enabled")]
    pub meetings: bool,
}

fn enabled() -> bool {
    true
}

impl Default for PushPreferences {
    fn default() -> Self {
        Self { direct_messages: true, calls: true, meetings: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WebPushFile {
    /// account id -> delivery preferences (absent = defaults)
    #[serde(default)]
    preferences: HashMap<i64, PushPreferences>,
    /// account id -> server channels (anything but DMs) the account
    /// explicitly turned message push on for. Opt-in: an absent entry means
    /// that account gets no channel message push at all, which is the promise
    /// the settings list makes. DMs never live here; they follow the
    /// account-level switch.
    #[serde(default)]
    push_channels: HashMap<i64, BTreeSet<String>>,
    /// PKCS8 PEM private key
    vapid_private_pem: Option<String>,
    /// Uncompressed public key, URL-safe base64 (no pad) — browser applicationServerKey
    vapid_public_b64: Option<String>,
    /// The contact an operator had chosen when the keys were made. Older builds
    /// wrote their own placeholder here, so it is used only when it can be
    /// reached (see `push_contact`).
    vapid_subject: Option<String>,
    /// endpoint -> subscription
    subscriptions: HashMap<String, PushSubscriptionRecord>,
}

/// The contact of a server that has no address of its own to give: the page of
/// this software.
const PROJECT_PAGE: &str = "https://github.com/AzureFoxStudios/wabi";

/// Whether a push service can take this as the server's contact (RFC 8292, 2.1).
/// It has to be an `https:` page or a `mailto:` address with a public name.
/// Apple refuses every notification signed with a `localhost` one ("403
/// BadJwtToken"), and iPhones and Safari then get none at all.
fn is_public_contact(contact: &str) -> bool {
    let host = if let Some(address) = contact.strip_prefix("mailto:") {
        match address.split_once('@') {
            Some((name, host))
                if !name.is_empty()
                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b)) =>
            {
                host.to_string()
            }
            _ => return false,
        }
    } else {
        match reqwest::Url::parse(contact) {
            Ok(url) if url.scheme() == "https" => url.host_str().unwrap_or_default().to_string(),
            _ => return false,
        }
    };
    let host = host.to_ascii_lowercase();
    let labels: Vec<&str> = host.split('.').collect();
    let named = labels.len() > 1
        && labels.iter().all(|label| {
            !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    // The last label of a name is never a number; that of an IPv4 address is.
    let last = labels.last().copied().unwrap_or_default();
    let private = ["localhost", "localdomain", "local", "internal", "lan", "home", "arpa", "test", "invalid", "example"];
    named && !last.bytes().all(|b| b.is_ascii_digit()) && !private.contains(&last)
}

/// The contact that goes with every notification: what the operator chose, else
/// the public address this server is known to have, else the project's page.
/// `addresses` may hold several, with commas between them.
fn push_contact(chosen: Option<&str>, stored: Option<&str>, addresses: &str) -> String {
    let chosen = chosen.map(str::trim).filter(|contact| !contact.is_empty());
    if let Some(contact) = chosen {
        if is_public_contact(contact) {
            return contact.to_string();
        }
        warn!(
            "WABI_VAPID_SUBJECT is not used: it has to be mailto:name@your-domain or \
             https://your-domain, with a name that is known on the internet. Apple refuses \
             every notification that comes with another one."
        );
    }
    if let Some(contact) = stored.filter(|contact| is_public_contact(contact)) {
        return contact.to_string();
    }
    addresses
        .split(',')
        .map(str::trim)
        .filter(|address| is_public_contact(address))
        .find_map(|address| Some(reqwest::Url::parse(address).ok()?.origin()))
        .filter(|origin| origin.is_tuple())
        .map_or_else(|| PROJECT_PAGE.to_string(), |origin| origin.ascii_serialization())
}

/// For Admin › Rules overview.
pub(crate) fn file_is_damaged(path: &Path) -> bool {
    match std::fs::read(path) {
        Ok(bytes) => crate::sidecar_store::from_object::<WebPushFile>(&bytes).is_err(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

#[derive(Clone)]
pub struct WebPushStore {
    path: PathBuf,
    /// The file could not be read and not be put aside: it is never written over.
    damaged: bool,
    /// See `push_contact`; worked out at every start, never written to the file.
    contact: Arc<str>,
    inner: Arc<RwLock<WebPushFile>>,
}

impl WebPushStore {
    pub fn new_persistent(data_dir: impl AsRef<Path>) -> Self {
        let path = data_dir.as_ref().join("web_push.json");
        // Never silently replace a file we cannot read: fresh VAPID keys strand
        // every existing subscription. The old one is kept for the operator.
        let (mut data, unusable): (WebPushFile, _) = crate::sidecar_store::read_or_set_aside(
            &path, "Every device has to switch notifications on again.");
        let damaged = unusable.is_some();
        let chosen = std::env::var("WABI_VAPID_SUBJECT").ok();
        let addresses = ["PUBLIC_URL", "WABI_CORS_ORIGINS"]
            .map(|name| std::env::var(name).unwrap_or_default())
            .join(",");
        let contact: Arc<str> =
            push_contact(chosen.as_deref(), data.vapid_subject.as_deref(), &addresses).into();

        if data.vapid_private_pem.is_none() || data.vapid_public_b64.is_none() {
            // Ensure the directory exists before writing the key file.
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match generate_vapid_keypair() {
                Ok((pem, pub_b64)) => {
                    data.vapid_private_pem = Some(pem);
                    data.vapid_public_b64 = Some(pub_b64);
                    data.vapid_subject = chosen;
                    if damaged {
                        return Self { path, damaged, contact, inner: Arc::new(RwLock::new(data)) };
                    }
                    match serde_json::to_string_pretty(&data)
                        .map_err(anyhow::Error::from)
                        .and_then(|json| write_private_atomic(&path, json.as_bytes()))
                    {
                        Ok(()) => info!("Generated Web Push VAPID keypair at {}", path.display()),
                        Err(err) => warn!(
                            "Generated a Web Push VAPID keypair but could not save it to {}: {err}",
                            path.display()
                        ),
                    }
                }
                Err(err) => {
                    warn!("Failed to generate VAPID keys: {err}");
                }
            }
        }

        Self {
            path,
            damaged,
            contact,
            inner: Arc::new(RwLock::new(data)),
        }
    }

    /// Change what is stored: a copy first, then the disk, and only then what
    /// is in memory. What could not be saved did not happen. When `change`
    /// answers None nothing changed and nothing is written.
    async fn change<T>(&self, change: impl FnOnce(&mut WebPushFile) -> Option<T>) -> anyhow::Result<Option<T>> {
        let mut guard = self.inner.write().await;
        let mut next = guard.clone();
        let answer = change(&mut next);
        if answer.is_some() {
            self.persist(&next)?;
            *guard = next;
        }
        Ok(answer)
    }

    pub async fn public_key(&self) -> Option<String> {
        self.inner.read().await.vapid_public_b64.clone()
    }

    /// Who a push service can turn to about this server's notifications.
    pub fn subject(&self) -> &str {
        &self.contact
    }

    pub async fn private_pem(&self) -> Option<String> {
        self.inner.read().await.vapid_private_pem.clone()
    }

    /// Register or refresh a device. A device re-subscribing with a new endpoint
    /// replaces its old one, and an account never keeps more than
    /// `max_per_user` devices (the least recently registered are evicted), so
    /// stored push secrets stay bounded.
    pub async fn upsert(&self, record: PushSubscriptionRecord, max_per_user: usize) -> anyhow::Result<()> {
        self.change(|guard| {
            let (user_id, device_id) = (record.user_id, record.device_id.clone());
            guard
                .subscriptions
                .retain(|endpoint, existing| {
                    *endpoint == record.endpoint
                        || !(existing.user_id == user_id && existing.device_id == device_id)
                });
            guard.subscriptions.insert(record.endpoint.clone(), record);
            let mut owned: Vec<(i64, String)> = guard
                .subscriptions
                .iter()
                .filter(|(_, r)| r.user_id == user_id)
                .map(|(endpoint, r)| (r.updated_at_ms, endpoint.clone()))
                .collect();
            if owned.len() > max_per_user.max(1) {
                owned.sort();
                for (_, endpoint) in owned.iter().take(owned.len() - max_per_user.max(1)) {
                    guard.subscriptions.remove(endpoint);
                }
            }
            Some(())
        }).await?;
        Ok(())
    }

    /// Remove an endpoint only when it belongs to the authenticated account.
    ///
    /// Endpoints are bearer-like opaque URLs supplied by push providers. Knowing
    /// another device's endpoint must never be sufficient to unsubscribe it.
    /// Returns `true` when an owned subscription was removed and `false` when
    /// the endpoint is absent or belongs to another user.
    pub async fn remove_endpoint_for_user(
        &self,
        user_id: i64,
        endpoint: &str,
    ) -> anyhow::Result<bool> {
        let removed = self.change(|data| {
            data.subscriptions.get(endpoint).filter(|record| record.user_id == user_id)?;
            data.subscriptions.remove(endpoint)
        }).await?;
        Ok(removed.is_some())
    }

    /// Remove these records of one account in a single write, but only those
    /// still stored exactly as they were read: a device that re-registered in
    /// the meantime (same endpoint, a new session or time) is kept. Returns
    /// how many were removed; records of other accounts are never touched.
    pub async fn remove_unchanged_for_user(
        &self,
        user_id: i64,
        judged: &[PushSubscriptionRecord],
    ) -> anyhow::Result<usize> {
        self.sign_out(|stored| judged.iter().any(|record| {
            stored.endpoint == record.endpoint
                && stored.user_id == user_id
                && record.user_id == user_id
                && stored.session_jti == record.session_jti
                && stored.session_iat == record.session_iat
                && stored.updated_at_ms == record.updated_at_ms
        })).await
    }

    /// Remove every device registered by exactly this access token (`jti`),
    /// used when the owner revokes that token by id. A device registered by
    /// another token of the same sign-in is not matched. An empty `jti` names no
    /// session and removes nothing (legacy records carry an empty one).
    pub async fn remove_for_session_jti(&self, jti: &str) -> anyhow::Result<usize> {
        if jti.is_empty() {
            return Ok(0);
        }
        self.sign_out(|r| r.session_jti == jti).await
    }

    /// Remove every device registered by any token of one sign-in (records
    /// whose `session_jti` is `<sign_in>.<token>`), used when that sign-in
    /// is signed out. Records without a sign-in id are kept.
    pub async fn remove_for_sign_in(&self, sign_in: &str) -> anyhow::Result<usize> {
        if sign_in.is_empty() {
            return Ok(0);
        }
        self.sign_out(|r| crate::state::RevocationStore::sign_in_of(&r.session_jti) == Some(sign_in)).await
    }

    /// The devices of a sign-in that ended, or that were signed off. They are gone from memory even when
    /// that cannot be saved: a "no" holds at once, and the error says that a
    /// restart may bring them back.
    async fn sign_out(&self, ended: impl Fn(&PushSubscriptionRecord) -> bool) -> anyhow::Result<usize> {
        let mut guard = self.inner.write().await;
        let before = guard.subscriptions.len();
        guard.subscriptions.retain(|_, r| !ended(r));
        let removed = before - guard.subscriptions.len();
        if removed > 0 {
            self.persist(&guard)?;
        }
        Ok(removed)
    }

    pub async fn remove_user_device(&self, user_id: i64, device_id: &str) -> anyhow::Result<()> {
        self.sign_out(|r| r.user_id == user_id && r.device_id == device_id).await?;
        Ok(())
    }

    pub async fn preferences_for(&self, user_id: i64) -> PushPreferences {
        self.inner.read().await.preferences.get(&user_id).copied().unwrap_or_default()
    }

    pub async fn set_preferences(&self, user_id: i64, preferences: PushPreferences) -> anyhow::Result<()> {
        self.change(|data| {
            if preferences == PushPreferences::default() {
                data.preferences.remove(&user_id);
            } else {
                data.preferences.insert(user_id, preferences);
            }
            Some(())
        }).await?;
        Ok(())
    }

    /// Server channels this account explicitly switched message push on for.
    /// Opt-in: an account that never chose has none, so no channel pushes.
    pub async fn push_channels_for(&self, user_id: i64) -> BTreeSet<String> {
        self.inner
            .read()
            .await
            .push_channels
            .get(&user_id)
            .cloned()
            .unwrap_or_default()
    }

    /// True only when the account turned this specific channel on.
    pub async fn push_channel_enabled(&self, user_id: i64, channel_id: &str) -> bool {
        self.inner
            .read()
            .await
            .push_channels
            .get(&user_id)
            .map(|channels| channels.contains(channel_id))
            .unwrap_or(false)
    }

    /// Accounts that switched message push on for this channel and have a
    /// registered device: the only ones a channel message can wake. One pass
    /// over the registered devices in memory. Says nothing about membership or
    /// access.
    pub async fn accounts_with_push_channel(&self, channel_id: &str) -> BTreeSet<i64> {
        let guard = self.inner.read().await;
        if guard.push_channels.is_empty() {
            return BTreeSet::new();
        }
        guard
            .subscriptions
            .values()
            .map(|record| record.user_id)
            .filter(|user_id| {
                guard
                    .push_channels
                    .get(user_id)
                    .is_some_and(|channels| channels.contains(channel_id))
            })
            .collect()
    }

    /// Replace an account's opt-in list. An empty list drops the entry so an
    /// account that turned everything back off leaves no stored state behind.
    pub async fn set_push_channels(&self, user_id: i64, channels: BTreeSet<String>) -> anyhow::Result<()> {
        self.change(|data| {
            if channels.is_empty() {
                data.push_channels.remove(&user_id);
            } else {
                data.push_channels.insert(user_id, channels);
            }
            Some(())
        }).await?;
        Ok(())
    }

    /// Switch channels on and off for an account and leave the others as they
    /// are, in one step, so that two screens (or a screen and the account's AI)
    /// never take each other's choice back. A channel named in both is off.
    /// `None`, and nothing changed, when the list would hold more than `most`.
    pub async fn change_push_channels(
        &self, user_id: i64, on: &BTreeSet<String>, off: &BTreeSet<String>, most: usize,
    ) -> anyhow::Result<Option<BTreeSet<String>>> {
        let changed = self.change(|data| {
            let before = data.push_channels.get(&user_id).cloned().unwrap_or_default();
            let after: BTreeSet<String> = before.union(on).filter(|id| !off.contains(*id)).cloned().collect();
            if after.len() > most && after.len() > before.len() {
                return None;
            }
            if after.is_empty() {
                data.push_channels.remove(&user_id);
            } else {
                data.push_channels.insert(user_id, after.clone());
            }
            Some(after)
        }).await?;
        Ok(changed)
    }

    pub async fn list_for_user(&self, user_id: i64) -> Vec<PushSubscriptionRecord> {
        self.inner
            .read()
            .await
            .subscriptions
            .values()
            .filter(|r| r.user_id == user_id)
            .cloned()
            .collect()
    }

    fn persist(&self, data: &WebPushFile) -> anyhow::Result<()> {
        anyhow::ensure!(!self.damaged, "web_push.json cannot be read, so nothing is saved in it until it is repaired or removed and the server restarted");
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(data)?;
        write_private_atomic(&self.path, json.as_bytes())
    }
}

/// The file holds the VAPID private key and every device's push secrets, so it
/// is owner-readable only and replaced atomically (a crash cannot leave a
/// half-written key file that regenerates keys and strands every subscription).
fn write_private_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // An older file may predate the restriction; tighten it either way.
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}


fn generate_vapid_keypair() -> anyhow::Result<(String, String)> {
    let signing_key = SigningKey::random(&mut OsRng);
    let pem = signing_key
        .to_pkcs8_pem(LineEnding::LF)
        .map_err(|e| anyhow::anyhow!("pkcs8 encode: {e}"))?
        .to_string();
    let verifying = signing_key.verifying_key();
    let public = PublicKey::from(verifying);
    // Uncompressed point 0x04 || x || y
    let encoded = public.to_sec1_bytes();
    let pub_b64 = URL_SAFE_NO_PAD.encode(encoded.as_ref());
    // silence unused STANDARD if any
    let _ = STANDARD;
    Ok((pem, pub_b64))
}

/// Build a minimal Web Push request body helper — actual HTTP send lives in api/push.rs
pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_dir(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("wabi-push-{name}-{nonce}"))
    }

    fn subscription(user_id: i64, endpoint: &str, device_id: &str) -> PushSubscriptionRecord {
        PushSubscriptionRecord {
            user_id,
            device_id: device_id.into(),
            endpoint: endpoint.into(),
            p256dh: "p256dh".into(),
            auth: "auth".into(),
            platform: "test".into(),
            user_agent: None,
            updated_at_ms: now_ms(),
            session_jti: String::new(),
            session_iat: 0,
        }
    }

    #[test]
    fn a_contact_that_apple_refuses_is_never_used() {
        for refused in [
            "mailto:admin@localhost", "https://localhost", "https://localhost:3001", "mailto:me@server.local",
            "https://192.0.2.4", "https://[2001:db8::1]", "https://wabi", "http://chat.wabi-test.org", "mailto:@wabi-test.org",
            "mailto:<me@wabi-test.org>", "mailto:Me <me@wabi-test.org>", "mailto: me@wabi-test.org ", "me@wabi-test.org", "",
        ] {
            assert!(!is_public_contact(refused), "{refused}");
            assert_eq!(push_contact(Some(refused), Some(refused), refused), PROJECT_PAGE, "{refused}");
        }
        for good in ["mailto:me@wabi-test.org", "https://chat.wabi-test.org", "https://chat.wabi-test.org:8443", PROJECT_PAGE] {
            assert!(is_public_contact(good), "{good}");
        }
    }

    #[test]
    fn the_operators_choice_comes_first_and_the_public_address_replaces_the_old_placeholder() {
        let placeholder = Some("mailto:admin@localhost");
        let origins = "http://localhost:3001, https://chat.wabi-test.org/a?b=c,https://other.wabi-test.org";
        assert_eq!(push_contact(Some("mailto:me@wabi-test.org"), Some("mailto:old@wabi-test.org"), origins), "mailto:me@wabi-test.org");
        assert_eq!(push_contact(None, Some("mailto:old@wabi-test.org"), origins), "mailto:old@wabi-test.org");
        assert_eq!(push_contact(None, placeholder, origins), "https://chat.wabi-test.org");
        assert_eq!(push_contact(Some("mailto:me@localhost"), placeholder, origins), "https://chat.wabi-test.org");
        assert_eq!(push_contact(Some("  "), placeholder, ","), PROJECT_PAGE);
        assert_eq!(push_contact(None, None, ""), PROJECT_PAGE);
    }

    /// The devices of an existing server keep their subscriptions: the keys stay,
    /// and only the contact beside them is another one.
    #[tokio::test]
    async fn an_older_file_keeps_its_keys_and_loses_the_placeholder() {
        let dir = test_dir("contact");
        let store = WebPushStore::new_persistent(&dir);
        store.upsert(subscription(7, "https://push.example/device", "phone"), 10).await.unwrap();
        let key = store.public_key().await.unwrap();
        let path = dir.join("web_push.json");
        let mut file: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        file["vapidSubject"] = "mailto:admin@localhost".into();
        std::fs::write(&path, file.to_string()).unwrap();

        let store = WebPushStore::new_persistent(&dir);
        assert!(is_public_contact(store.subject()), "{}", store.subject());
        assert_eq!(store.public_key().await.unwrap(), key);
        assert_eq!(store.list_for_user(7).await.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn endpoint_unsubscribe_cannot_remove_another_users_device() {
        let dir = test_dir("ownership");
        std::fs::create_dir_all(&dir).unwrap();
        let store = WebPushStore::new_persistent(&dir);
        store.upsert(subscription(7, "https://push.example/device", "phone"), 10).await.unwrap();

        let removed = store
            .remove_endpoint_for_user(8, "https://push.example/device")
            .await
            .unwrap();
        assert!(!removed);
        assert_eq!(store.list_for_user(7).await.len(), 1);

        let removed = store
            .remove_endpoint_for_user(7, "https://push.example/device")
            .await
            .unwrap();
        assert!(removed);
        assert!(store.list_for_user(7).await.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    fn subscription_at(user_id: i64, endpoint: &str, device_id: &str, at: i64) -> PushSubscriptionRecord {
        PushSubscriptionRecord { updated_at_ms: at, ..subscription(user_id, endpoint, device_id) }
    }

    #[tokio::test]
    async fn a_device_that_resubscribes_replaces_its_old_endpoint() {
        let dir = test_dir("resubscribe");
        let store = WebPushStore::new_persistent(&dir);
        store.upsert(subscription(1, "https://push.example/old", "phone"), 10).await.unwrap();
        store.upsert(subscription(1, "https://push.example/new", "phone"), 10).await.unwrap();
        let subs = store.list_for_user(1).await;
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].endpoint, "https://push.example/new");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn deleting_a_judged_record_keeps_a_device_that_registered_again_meanwhile() {
        let dir = test_dir("judged");
        let store = WebPushStore::new_persistent(&dir);
        let old = PushSubscriptionRecord {
            session_jti: "ended-sign-in.token".into(),
            session_iat: 100,
            ..subscription_at(1, "https://push.example/phone", "phone", 1_000)
        };
        store.upsert(old.clone(), 10).await.unwrap();
        store.upsert(subscription(1, "https://push.example/laptop", "laptop"), 10).await.unwrap();
        let judged = store.list_for_user(1).await.into_iter().filter(|r| r.device_id == "phone").collect::<Vec<_>>();
        // Between judging and deleting, the browser signs in again and
        // re-registers the same endpoint with its new session.
        let fresh = PushSubscriptionRecord {
            session_jti: "new-sign-in.token".into(),
            session_iat: 200,
            ..subscription_at(1, "https://push.example/phone", "phone", 2_000)
        };
        store.upsert(fresh, 10).await.unwrap();
        assert_eq!(store.remove_unchanged_for_user(1, &judged).await.unwrap(), 0);
        let phone = store.list_for_user(1).await.into_iter().find(|r| r.device_id == "phone");
        assert_eq!(
            phone.map(|r| r.session_jti),
            Some("new-sign-in.token".to_string()),
            "the fresh registration was deleted with the judged one"
        );
        // Twin: a judged record that is still stored as read is deleted.
        assert_eq!(store.remove_unchanged_for_user(1, &store.list_for_user(1).await).await.unwrap(), 2);
        assert!(store.list_for_user(1).await.is_empty());
        assert_eq!(store.remove_unchanged_for_user(2, &[old]).await.unwrap(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_account_cannot_accumulate_unbounded_devices() {
        let dir = test_dir("cap");
        let store = WebPushStore::new_persistent(&dir);
        for n in 0..5 {
            store
                .upsert(subscription_at(1, &format!("https://push.example/{n}"), &format!("d{n}"), 100 + n), 3)
                .await
                .unwrap();
        }
        store.upsert(subscription_at(2, "https://push.example/other", "x", 1), 3).await.unwrap();
        let mut kept: Vec<_> = store.list_for_user(1).await.into_iter().map(|s| s.device_id).collect();
        kept.sort();
        assert_eq!(kept, ["d2", "d3", "d4"], "the oldest registrations are evicted");
        assert_eq!(store.list_for_user(2).await.len(), 1, "another account is untouched");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn preferences_default_on_persist_and_collapse_back_to_default() {
        let dir = test_dir("prefs");
        let store = WebPushStore::new_persistent(&dir);
        assert_eq!(store.preferences_for(5).await, PushPreferences { direct_messages: true, calls: true, meetings: true });
        store
            .set_preferences(5, PushPreferences { direct_messages: false, calls: true, meetings: true })
            .await
            .unwrap();
        let reopened = WebPushStore::new_persistent(&dir);
        assert!(!reopened.preferences_for(5).await.direct_messages);
        assert!(reopened.preferences_for(5).await.calls);
        assert!(reopened.preferences_for(6).await.direct_messages, "other accounts keep defaults");
        reopened.set_preferences(5, PushPreferences::default()).await.unwrap();
        assert!(!std::fs::read_to_string(dir.join("web_push.json")).unwrap().contains("\"5\""));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn switching_some_channels_leaves_the_others_and_never_grows_past_the_most() {
        let dir = test_dir("channels-change");
        let store = WebPushStore::new_persistent(&dir);
        let set = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<BTreeSet<String>>();
        store.set_push_channels(5, set(&["a", "b"])).await.unwrap();
        let after = store.change_push_channels(5, &set(&["c", "d"]), &set(&["a", "d"]), 3).await.unwrap();
        assert_eq!(after, Some(set(&["b", "c"])), "named in both is off");
        assert_eq!(store.change_push_channels(5, &set(&["e", "f"]), &set(&[]), 3).await.unwrap(), None);
        assert_eq!(WebPushStore::new_persistent(&dir).push_channels_for(5).await, set(&["b", "c"]), "a refusal changes nothing");
        // A list that is already too long can still be made shorter.
        assert_eq!(store.change_push_channels(5, &set(&[]), &set(&["b"]), 0).await.unwrap(), Some(set(&["c"])));
        store.change_push_channels(5, &set(&[]), &set(&["c"]), 3).await.unwrap();
        assert!(!std::fs::read_to_string(dir.join("web_push.json")).unwrap().contains("\"5\""), "nothing on leaves nothing stored");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn message_push_is_opt_in_per_channel_and_collapses_back() {
        let dir = test_dir("channels");
        let store = WebPushStore::new_persistent(&dir);
        assert!(
            store.push_channels_for(5).await.is_empty(),
            "an untouched account starts with nothing enabled"
        );
        assert!(!store.push_channel_enabled(5, "ch_general").await);

        store
            .set_push_channels(
                5,
                BTreeSet::from(["ch_general".into(), "group-a".into()]),
            )
            .await
            .unwrap();
        assert!(store.push_channel_enabled(5, "ch_general").await);
        assert!(store.push_channel_enabled(5, "group-a").await);
        assert!(
            !store.push_channel_enabled(6, "ch_general").await,
            "the opt-in is per account"
        );

        let reopened = WebPushStore::new_persistent(&dir);
        assert!(
            reopened.push_channel_enabled(5, "group-a").await,
            "choices survive a restart"
        );

        reopened.set_push_channels(5, BTreeSet::new()).await.unwrap();
        assert!(!reopened.push_channel_enabled(5, "group-a").await);
        assert!(
            !std::fs::read_to_string(dir.join("web_push.json")).unwrap().contains("\"5\""),
            "an emptied choice drops the entry entirely"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn records_written_before_sessions_were_recorded_still_load() {
        let dir = test_dir("legacy");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("web_push.json"),
            r#"{"subscriptions":{"https://push.example/a":{"userId":4,"deviceId":"d","endpoint":"https://push.example/a","p256dh":"k","auth":"s","platform":"web","userAgent":null,"updatedAtMs":5}}}"#,
        )
        .unwrap();
        let store = WebPushStore::new_persistent(&dir);
        let records = store.list_for_user(4).await;
        assert_eq!(records.len(), 1);
        assert_eq!((records[0].session_jti.as_str(), records[0].session_iat), ("", 0));
        assert_eq!(store.remove_for_session_jti("").await.unwrap(), 0, "an empty jti names no session");
        assert_eq!(store.list_for_user(4).await.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn keys_survive_a_restart_so_subscriptions_stay_valid() {
        let dir = test_dir("keys");
        let first = WebPushStore::new_persistent(&dir).public_key().await.unwrap();
        let second = WebPushStore::new_persistent(&dir).public_key().await.unwrap();
        assert_eq!(first, second);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_key_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir("perms");
        let store = WebPushStore::new_persistent(&dir);
        store.upsert(subscription(1, "https://push.example/a", "d"), 10).await.unwrap();
        let mode = std::fs::metadata(dir.join("web_push.json")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_unreadable_file_is_kept_aside_not_silently_replaced() {
        let dir = test_dir("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("web_push.json"), "{ this is not json").unwrap();
        let store = WebPushStore::new_persistent(&dir);
        assert!(store.public_key().await.is_some(), "usable keys are generated");
        let preserved = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains("web_push.json.damaged-"));
        assert!(preserved, "the unreadable original must be preserved for the operator");
        let _ = std::fs::remove_dir_all(dir);
    }
}
