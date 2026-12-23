//! Persistent, transport-neutral voice-channel policy plus volatile admission state.
//!
//! Voice policy belongs to the Wabi Authority, not LiveKit/mediasoup/P2P. The
//! current WabiDB Channel record does not yet carry voice-specific settings, so
//! this small authority-owned registry makes the existing settings real and
//! restart-safe without coupling the media work to a storage-schema migration.
//! Admission state is intentionally NOT persisted: it is bound to a live
//! Socket.IO connection and exists only to authorize realtime transports.

use axum::{
    extract::{Path as AxumPath, State},
    routing::get as route_get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
};
use wabidb::engine::wabi_store::WabiStore;

use crate::{auth_extractor::AuthUser, error::AppError, state::AppState};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VoiceEntryMode {
    #[default]
    Open,
    /// Join the room but begin suppressed. The user may unmute themselves unless
    /// another server-side moderation rule also forbids publication.
    Muted,
    /// Audience/listener admission. The Authority must not grant microphone,
    /// camera, or screen publication to this admission.
    ListenOnly,
}

/// Who may still speak while a room is listen-only (owner's answer 21).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ListenOnlySpeakers {
    /// Only the owner. Only the owner chooses this, or changes away from it.
    Owner,
    Admins,
    Moderators,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceChannelPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bitrate_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_limit: Option<u32>,
    #[serde(default)]
    pub force_solo: bool,
    #[serde(default)]
    pub entry_mode: VoiceEntryMode,
    /// Read through `effective_speakers`. Saved in `SPEAKERS_FILE`, not beside
    /// the other fields: the version before this setting drops a field it does
    /// not know from every room as soon as anybody saves any room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_only_speakers: Option<ListenOnlySpeakers>,
}

/// Who speaks in a listen-only room. A listen-only room with no saved choice
/// was made before the setting existed: it stays as strict as it was, except
/// that the owner is never silenced.
pub fn effective_speakers(policy: &VoiceChannelPolicy) -> ListenOnlySpeakers {
    match (policy.listen_only_speakers, policy.entry_mode) {
        (Some(chosen), _) => chosen,
        (None, VoiceEntryMode::ListenOnly) => ListenOnlySpeakers::Owner,
        (None, _) => ListenOnlySpeakers::Admins,
    }
}

/// Whether the change is the owner's alone: it chooses "owner only" or leaves
/// it, or starts or stops a listen-only room that silences admins.
fn needs_owner(current: &VoiceChannelPolicy, next: &VoiceChannelPolicy) -> bool {
    let owner_only = |policy: &VoiceChannelPolicy| effective_speakers(policy) == ListenOnlySpeakers::Owner;
    let silences_admins = |policy: &VoiceChannelPolicy| {
        policy.entry_mode == VoiceEntryMode::ListenOnly && owner_only(policy)
    };
    owner_only(current) != owner_only(next) || silences_admins(current) != silences_admins(next)
}

/// Whether joining this room makes `user_id` a listener because of the room's
/// rule. A role that cannot be read counts as not held, so that person listens.
pub async fn listens_by_policy(
    state: &AppState,
    policy: &VoiceChannelPolicy,
    user_id: i64,
    is_guest: bool,
) -> bool {
    if policy.entry_mode != VoiceEntryMode::ListenOnly {
        return false;
    }
    if user_id <= 0 || is_guest {
        return true;
    }
    if state.is_owner(user_id).await {
        return false;
    }
    let speakers = effective_speakers(policy);
    let speaks = match speakers {
        ListenOnlySpeakers::Owner => false,
        ListenOnlySpeakers::Admins => state.is_admin(user_id).await,
        ListenOnlySpeakers::Moderators => {
            state.is_admin(user_id).await || state.has_role(user_id, "Moderator").await
        }
    };
    !speaks
}

/// Authoritative result of one Socket.IO voice admission. The HTTP/SFU broker
/// must match channel + user + socket; account identity alone is insufficient
/// because one account can have several devices with different admission modes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VoiceAdmission {
    pub channel_id: String,
    pub user_id: i64,
    pub socket_id: String,
    pub listening_only: bool,
    pub policy_listening_only: bool,
    pub muted_on_entry: bool,
    pub server_muted: bool,
    pub server_deafened: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoicePolicyFile {
    #[serde(default)]
    channels: HashMap<String, VoiceChannelPolicy>,
}

const SPEAKERS_FILE: &str = "voice_listen_only_speakers.json";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct SpeakersFile {
    channels: std::collections::BTreeMap<String, ListenOnlySpeakers>,
}

impl VoicePolicyFile {
    /// The two files this is saved as: the rules without the speaker choices,
    /// exactly as the previous version writes them, and the choices.
    fn split(&self) -> (VoicePolicyFile, SpeakersFile) {
        let mut rules = self.clone();
        let mut speakers = SpeakersFile::default();
        for (id, policy) in rules.channels.iter_mut() {
            if let Some(chosen) = policy.listen_only_speakers.take() {
                speakers.channels.insert(id.clone(), chosen);
            }
        }
        (rules, speakers)
    }
}

type StoreCache = HashMap<PathBuf, VoicePolicyFile>;
// The Authority data-directory namespace matches the policy cache. It is an
// internal ownership key, not a credential or a shared cross-server identity.
type AdmissionMap = HashMap<(String, String), HashMap<String, VoiceAdmission>>;

fn cache() -> &'static RwLock<StoreCache> {
    static CACHE: OnceLock<RwLock<StoreCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn admissions() -> &'static RwLock<AdmissionMap> {
    static ADMISSIONS: OnceLock<RwLock<AdmissionMap>> = OnceLock::new();
    ADMISSIONS.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn record_admission(data_dir: &str, channel_id: &str, mut admission: VoiceAdmission) {
    admission.channel_id = channel_id.to_string();
    admissions()
        .write()
        .expect("voice admission registry")
        .entry((data_dir.to_string(), channel_id.to_string()))
        .or_default()
        .insert(admission.socket_id.clone(), admission);
}

/// What staff did, on an admission that is still there. One step, so an
/// admission that was just taken away does not come back.
pub fn update_admission(data_dir: &str, channel_id: &str, user_id: i64, socket_id: &str, server_muted: bool, server_deafened: bool) {
    let mut guard = admissions().write().expect("voice admission registry");
    if let Some(admission) = guard
        .get_mut(&(data_dir.to_string(), channel_id.to_string()))
        .and_then(|channel| channel.get_mut(socket_id))
        .filter(|admission| admission.user_id == user_id)
    {
        admission.server_muted = server_muted;
        admission.server_deafened = server_deafened;
    }
}

/// Take away every admission of an account, in all voice rooms. Returns the
/// room and the socket of each.
pub fn remove_account_admissions(data_dir: &str, user_id: i64) -> Vec<(String, String)> {
    let mut removed = Vec::new();
    admissions().write().expect("voice admission registry").retain(|(scope, channel_id), devices| {
        if scope == data_dir {
            devices.retain(|socket_id, device| {
                let keep = device.user_id != user_id;
                if !keep {
                    removed.push((channel_id.clone(), socket_id.clone()));
                }
                keep
            });
        }
        !devices.is_empty()
    });
    removed
}

pub fn remove_admission(data_dir: &str, channel_id: &str, socket_id: &str) {
    let mut guard = admissions().write().expect("voice admission registry");
    if let Some(channel) = guard.get_mut(&(data_dir.to_string(), channel_id.to_string())) {
        channel.remove(socket_id);
        if channel.is_empty() {
            guard.remove(&(data_dir.to_string(), channel_id.to_string()));
        }
    }
}

pub fn remove_socket_admissions(data_dir: &str, socket_id: &str) {
    let mut guard = admissions().write().expect("voice admission registry");
    guard.retain(|(scope, _), channel| {
        if scope != data_dir {
            return true;
        }
        channel.remove(socket_id);
        !channel.is_empty()
    });
}

pub fn admission_for(
    data_dir: &str,
    channel_id: &str,
    user_id: i64,
    socket_id: &str,
) -> Option<VoiceAdmission> {
    admissions()
        .read()
        .expect("voice admission registry")
        .get(&(data_dir.to_string(), channel_id.to_string()))
        .and_then(|channel| channel.get(socket_id))
        .filter(|admission| admission.user_id == user_id && admission.channel_id == channel_id)
        .cloned()
}

pub fn account_admissions(data_dir: &str, channel_id: &str, user_id: i64) -> Vec<VoiceAdmission> {
    admissions()
        .read()
        .expect("voice admission registry")
        .get(&(data_dir.to_string(), channel_id.to_string()))
        .map(|devices| {
            devices
                .values()
                .filter(|device| device.user_id == user_id)
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// Every account with a device admitted to the room, also one that a mute took
/// off the room's list.
pub fn admitted_accounts(data_dir: &str, channel_id: &str) -> Vec<i64> {
    admissions()
        .read()
        .expect("voice admission registry")
        .get(&(data_dir.to_string(), channel_id.to_string()))
        .map(|devices| devices.values().map(|device| device.user_id).collect())
        .unwrap_or_default()
}

fn store_path(data_dir: &str) -> PathBuf {
    PathBuf::from(data_dir).join("voice_policies.json")
}

fn read_file<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(format!("read voice policies: {error}")),
    };
    if raw.len() > 2 * 1024 * 1024 {
        return Err("voice policy file too large".into());
    }
    crate::sidecar_store::from_object(&raw).map_err(|error| format!("decode voice policies: {error}"))
}

/// For Admin › Rules overview, each file by itself.
pub(crate) fn file_reads(data_dir: &str) -> bool {
    read_file::<VoicePolicyFile>(&store_path(data_dir)).is_ok_and(|file| file.channels.values().all(|policy| validate(policy).is_ok()))
}

pub(crate) fn speakers_file_reads(data_dir: &str) -> bool {
    read_file::<SpeakersFile>(&store_path(data_dir).with_file_name(SPEAKERS_FILE)).is_ok()
}

/// Both files, or an error if either cannot be read: no room then admits anybody.
fn load(path: &Path) -> Result<VoicePolicyFile, String> {
    let mut store: VoicePolicyFile = read_file(path)?;
    let speakers: SpeakersFile = read_file(&path.with_file_name(SPEAKERS_FILE))?;
    for (id, chosen) in speakers.channels {
        store.channels.entry(id).or_default().listen_only_speakers = Some(chosen);
    }
    for policy in store.channels.values() {
        validate(policy)?;
    }
    Ok(store)
}

pub fn get(data_dir: &str, channel_id: &str) -> Result<VoiceChannelPolicy, String> {
    let path = store_path(data_dir);
    let mut guard = cache()
        .write()
        .map_err(|_| "voice policy cache poisoned".to_string())?;
    if !guard.contains_key(&path) {
        guard.insert(path.clone(), load(&path)?);
    }
    Ok(guard[&path]
        .channels
        .get(channel_id)
        .cloned()
        .unwrap_or_default())
}

pub fn set(
    data_dir: &str,
    channel_id: &str,
    policy: VoiceChannelPolicy,
) -> Result<VoiceChannelPolicy, String> {
    if channel_id.trim().is_empty() {
        return Err("channel id is required".into());
    }
    validate(&policy)?;
    let path = store_path(data_dir);
    let mut guard = cache()
        .write()
        .map_err(|_| "voice policy cache poisoned".to_string())?;
    let before = match guard.get(&path) {
        Some(store) => store.clone(),
        None => load(&path)?,
    };
    let mut store = before.clone();
    store
        .channels
        .insert(channel_id.to_string(), policy.clone());
    persist(&path, &before, &store)?;
    guard.insert(path, store);
    Ok(policy)
}

/// `merge_from_value` onto the saved policy, saved again.
#[cfg(test)]
fn update_from_value(data_dir: &str, channel_id: &str, value: &Value) -> Result<VoiceChannelPolicy, String> {
    set(data_dir, channel_id, merge_from_value(&get(data_dir, channel_id)?, value)?)
}

/// Merge the frontend's existing `voiceSettings` object into the persistent
/// Wabi policy. Missing fields keep their previous value; explicit null clears
/// optional values. Unknown fields are ignored so older/newer clients can
/// interoperate during rolling upgrades.
fn merge_from_value(
    current: &VoiceChannelPolicy,
    value: &Value,
) -> Result<VoiceChannelPolicy, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "voiceSettings must be an object".to_string())?;
    let mut next = current.clone();

    if let Some(raw) = object.get("bitrateMode") {
        next.bitrate_mode = if raw.is_null() {
            None
        } else {
            let mode = raw
                .as_str()
                .ok_or_else(|| "bitrateMode must be a string or null".to_string())?
                .trim()
                .to_ascii_lowercase();
            if !matches!(mode.as_str(), "auto" | "low" | "standard" | "high") {
                return Err("unsupported bitrateMode".into());
            }
            Some(mode)
        };
    }

    if let Some(raw) = object.get("userLimit") {
        next.user_limit = if raw.is_null() {
            None
        } else {
            let limit = raw
                .as_u64()
                .ok_or_else(|| "userLimit must be an integer or null".to_string())?;
            if !(1..=99).contains(&limit) {
                return Err("userLimit must be between 1 and 99".into());
            }
            Some(limit as u32)
        };
    }

    if let Some(raw) = object.get("forceSolo") {
        next.force_solo = raw
            .as_bool()
            .ok_or_else(|| "forceSolo must be a boolean".to_string())?;
    }

    if let Some(raw) = object.get("entryMode") {
        let mode = raw
            .as_str()
            .ok_or_else(|| "entryMode must be a string".to_string())?;
        next.entry_mode = match mode {
            "open" => VoiceEntryMode::Open,
            "muted" => VoiceEntryMode::Muted,
            "listen_only" | "listen-only" => VoiceEntryMode::ListenOnly,
            _ => return Err("entryMode must be open, muted, or listen_only".into()),
        };
    }

    if let Some(raw) = object.get("listenOnlySpeakers") {
        next.listen_only_speakers = Some(match raw.as_str() {
            Some("owner") => ListenOnlySpeakers::Owner,
            Some("admins") => ListenOnlySpeakers::Admins,
            Some("moderators") => ListenOnlySpeakers::Moderators,
            _ => return Err("listenOnlySpeakers must be owner, admins or moderators".into()),
        });
    } else if current.entry_mode != VoiceEntryMode::ListenOnly
        && next.entry_mode == VoiceEntryMode::ListenOnly
    {
        // Somebody makes the room listen-only now: write down who speaks, so it
        // is not taken for a room from before the setting.
        next.listen_only_speakers.get_or_insert(ListenOnlySpeakers::Admins);
    }

    Ok(next)
}

pub fn remove(data_dir: &str, channel_id: &str) -> Result<(), String> {
    let path = store_path(data_dir);
    let mut guard = cache()
        .write()
        .map_err(|_| "voice policy cache poisoned".to_string())?;
    let before = match guard.get(&path) {
        Some(store) => store.clone(),
        None => load(&path)?,
    };
    let mut store = before.clone();
    if store.channels.remove(channel_id).is_some() {
        persist(&path, &before, &store)?;
    }
    guard.insert(path, store);
    Ok(())
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/{channel_id}",
            route_get(get_policy_route).put(put_policy_route),
        )
        .route("/{channel_id}/restrictions/{user_id}", axum::routing::get(get_restrictions_route))
        .with_state(state)
}

async fn get_policy_route(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(channel_id): AxumPath<String>,
) -> Result<Json<Value>, AppError> {
    let channel = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    if channel.channel_kind != wabidb::domain::ChannelKind::Voice {
        return Err(AppError::BadRequest(
            "voice policy only applies to voice channels".into(),
        ));
    }
    let policy = get(&state.config.data_dir, &channel_id).map_err(AppError::Internal)?;
    Ok(Json(
        json!({ "channelId": channel_id, "voiceSettings": policy }),
    ))
}

/// Where a mute or deafen of `target` that holds in `channel_id` was put, as
/// `viewer` may know it: a room the viewer cannot open is counted, not named.
pub async fn restriction_places(
    state: &AppState,
    viewer: i64,
    channel_id: &str,
    target: i64,
) -> Result<(Value, Value), String> {
    let read = |error: wabidb::error::WabiError| error.to_string();
    let lineage = state.wdb.voice_lineage(channel_id).await.map_err(read)?;
    let mut lists = Vec::new();
    for rooms in [
        state.wdb.muted_in(&lineage, target as u64).map_err(read)?,
        state.wdb.deafened_in(&lineage, target as u64).map_err(read)?,
    ] {
        let mut places = Vec::new();
        for room in rooms {
            places.push(match crate::channel_access::require_access(state, viewer, &room).await {
                Ok(channel) => json!({ "channelId": room, "name": channel.name }),
                Err(_) => json!({ "channelId": null, "name": null }),
            });
        }
        lists.push(Value::Array(places));
    }
    let deafened = lists.pop().unwrap_or_default();
    Ok((lists.pop().unwrap_or_default(), deafened))
}

/// Tells staff who can open the room where a mute or deafen of one person was put.
async fn get_restrictions_route(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath((channel_id, user_id)): AxumPath<(String, i64)>,
) -> Result<Json<Value>, AppError> {
    let channel = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    if auth.is_guest
        || auth.is_bot
        || !(state.is_admin(auth.user_id).await || state.has_role(auth.user_id, "Moderator").await)
    {
        return Err(AppError::Forbidden("Only staff can see where a mute was placed".into()));
    }
    if channel.channel_kind != wabidb::domain::ChannelKind::Voice || user_id <= 0 {
        return Err(AppError::BadRequest("Choose a person in a voice room".into()));
    }
    let (muted_in, deafened_in) = restriction_places(&state, auth.user_id, &channel_id, user_id)
        .await
        .map_err(AppError::Internal)?;
    Ok(Json(json!({ "channelId": channel_id, "mutedIn": muted_in, "deafenedIn": deafened_in })))
}

async fn put_policy_route(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    AxumPath(channel_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let membership = state.membership_gate.clone().write_owned().await;
    let authorization = auth.admit_current(&state).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            let _membership = membership;
            crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
            if auth.is_guest || auth.is_bot || !state.is_admin(auth.user_id).await {
                return Err(AppError::Unauthorized(
                    "only admins can change voice policy".into(),
                ));
            }
            let channel = state
                .wdb
                .get_channel(&channel_id)
                .await?
                .ok_or_else(|| AppError::NotFound(format!("Channel {channel_id} not found")))?;
            if channel.channel_kind != wabidb::domain::ChannelKind::Voice {
                return Err(AppError::BadRequest(
                    "voice policy only applies to voice channels".into(),
                ));
            }
            let settings = body.get("voiceSettings").unwrap_or(&body);
            // The membership writer above keeps another save from coming between.
            let current = get(&state.config.data_dir, &channel_id).map_err(AppError::BadRequest)?;
            let next = merge_from_value(&current, settings).map_err(AppError::BadRequest)?;
            if needs_owner(&current, &next) && !state.is_owner(auth.user_id).await {
                return Err(AppError::Forbidden(
                    "Only the server owner can make a listen-only room silence admins, or undo that".into(),
                ));
            }
            let policy = set(&state.config.data_dir, &channel_id, next).map_err(AppError::BadRequest)?;

            if let Some(io) = state.socket_io() {
                crate::socketio::emit_to_channel_viewers(
                    &io,
                    &state,
                    &[channel_id.as_str()],
                    None,
                    "channel-updated",
                    &json!({ "channelId": channel_id, "voiceSettings": policy }),
                )
                .await;
            }
            Ok(Json(
                json!({ "channelId": channel_id, "voiceSettings": policy }),
            ))
        })
        .await
}

fn validate(policy: &VoiceChannelPolicy) -> Result<(), String> {
    if let Some(limit) = policy.user_limit {
        if !(1..=99).contains(&limit) {
            return Err("userLimit must be between 1 and 99".into());
        }
    }
    if let Some(mode) = policy.bitrate_mode.as_deref() {
        if !matches!(mode, "auto" | "low" | "standard" | "high") {
            return Err("unsupported bitrateMode".into());
        }
    }
    Ok(())
}

/// Save what changed. A choice is written before the rule that uses it, so a
/// crash between the two leaves the old rule in place. If the rules cannot be
/// written, the old choices go back: what was refused must not appear later.
fn persist(path: &Path, before: &VoicePolicyFile, after: &VoicePolicyFile) -> Result<(), String> {
    let ((_, old_speakers), (rules, speakers)) = (before.split(), after.split());
    let speakers_path = path.with_file_name(SPEAKERS_FILE);
    if speakers != old_speakers {
        write_file(&speakers_path, &speakers)?;
    }
    write_file(path, &rules).inspect_err(|_| {
        if speakers != old_speakers {
            if let Err(error) = write_file(&speakers_path, &old_speakers) {
                tracing::error!(%error, "voice policy: a refused speaker choice could not be taken back on disk");
            }
        }
    })
}

fn write_file<T: Serialize>(path: &Path, store: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("create voice policy directory: {error}"))?;
    }
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|error| format!("serialize voice policies: {error}"))?;
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temp)
        .map_err(|error| format!("create voice policy temp file: {error}"))?;
    let result = (|| -> Result<(), String> {
        file.write_all(&bytes)
            .map_err(|error| format!("write voice policies: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("sync voice policies: {error}"))?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|error| format!("replace voice policies: {error}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
pub fn clear_cache_for_tests(data_dir: &str) {
    cache()
        .write()
        .expect("voice policy cache")
        .remove(&store_path(data_dir));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_round_trips_and_survives_cache_reload() {
        let root = std::env::temp_dir().join(format!("wabi-voice-policy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy().to_string();
        let stored = update_from_value(
            &dir,
            "voice-a",
            &serde_json::json!({
                "bitrateMode": "high",
                "userLimit": 25,
                "forceSolo": false,
                "entryMode": "muted"
            }),
        )
        .unwrap();
        assert_eq!(stored.entry_mode, VoiceEntryMode::Muted);
        assert_eq!(stored.user_limit, Some(25));

        clear_cache_for_tests(&dir);
        let reopened = get(&dir, "voice-a").unwrap();
        assert_eq!(reopened, stored);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn listen_only_and_invalid_limits_are_distinct() {
        let root = std::env::temp_dir().join(format!("wabi-voice-policy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy().to_string();
        let stored = update_from_value(
            &dir,
            "voice-a",
            &serde_json::json!({ "entryMode": "listen_only" }),
        )
        .unwrap();
        assert_eq!(stored.entry_mode, VoiceEntryMode::ListenOnly);
        assert!(
            update_from_value(&dir, "voice-a", &serde_json::json!({ "userLimit": 0 })).is_err()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn admission_is_bound_to_exact_user_and_socket() {
        remove_socket_admissions("authority-a", "sock-a");
        record_admission(
            "authority-a",
            "voice-a",
            VoiceAdmission {
                channel_id: "voice-a".into(),
                user_id: 7,
                socket_id: "sock-a".into(),
                listening_only: true,
                policy_listening_only: true,
                muted_on_entry: false,
                server_muted: false,
                server_deafened: false,
            },
        );
        let admission = admission_for("authority-a", "voice-a", 7, "sock-a").expect("admission");
        assert_eq!(admission.channel_id, "voice-a");
        assert!(admission_for("authority-a", "voice-a", 8, "sock-a").is_none());
        assert!(admission_for("authority-a", "voice-a", 7, "sock-b").is_none());
        remove_admission("authority-a", "voice-a", "sock-a");
        assert!(admission_for("authority-a", "voice-a", 7, "sock-a").is_none());
    }
    #[test]
    fn malformed_policy_cannot_restore_open_defaults() {
        let root = std::env::temp_dir().join(format!(
            "wabi-corrupt-voice-policy-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy();
        let path = store_path(&dir);
        std::fs::write(&path, br#"{"channels":{"voice":{"entryMode":"typo"}}}"#).unwrap();
        assert!(get(&dir, "voice").is_err());
        assert!(update_from_value(&dir, "voice", &json!({"entryMode":"open"})).is_err());
        std::fs::write(&path, br#"{"channels":{"voice":{"userLimit":0}}}"#).unwrap();
        assert!(get(&dir, "voice").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_policy_publication_keeps_previous_cached_permissions() {
        let root =
            std::env::temp_dir().join(format!("wabi-failed-voice-policy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy();
        let old = update_from_value(&dir, "voice", &json!({"entryMode":"listen_only"})).unwrap();
        let path = store_path(&dir);
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(update_from_value(&dir, "voice", &json!({"entryMode":"open"})).is_err());
        assert_eq!(get(&dir, "voice").unwrap(), old);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn authority_admissions_do_not_share_channel_or_account_identity() {
        let channel = format!("scope-test-{}", uuid::Uuid::new_v4());
        let admission = |listening_only| VoiceAdmission {
            channel_id: channel.clone(),
            user_id: 7,
            socket_id: "same-device".into(),
            listening_only,
            policy_listening_only: listening_only,
            muted_on_entry: false,
            server_muted: false,
            server_deafened: false,
        };
        record_admission("authority-one", &channel, admission(true));
        record_admission("authority-two", &channel, admission(false));
        assert!(
            admission_for("authority-one", &channel, 7, "same-device")
                .unwrap()
                .listening_only
        );
        assert!(
            !admission_for("authority-two", &channel, 7, "same-device")
                .unwrap()
                .listening_only
        );
        assert_eq!(account_admissions("authority-one", &channel, 7).len(), 1);
        assert!(account_admissions("authority-three", &channel, 7).is_empty());
        remove_admission("authority-one", &channel, "same-device");
        assert!(admission_for("authority-one", &channel, 7, "same-device").is_none());
        assert!(admission_for("authority-two", &channel, 7, "same-device").is_some());
        record_admission("authority-one", &channel, admission(true));
        remove_socket_admissions("authority-one", "same-device");
        assert!(admission_for("authority-one", &channel, 7, "same-device").is_none());
        assert!(admission_for("authority-two", &channel, 7, "same-device").is_some());
        remove_admission("authority-two", &channel, "same-device");
    }

    fn fresh_dir() -> (PathBuf, String) {
        let root = std::env::temp_dir().join(format!("wabi-speakers-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = root.to_string_lossy().to_string();
        (root, dir)
    }

    #[test]
    fn a_room_without_a_saved_choice_is_strict_only_when_it_is_already_listen_only() {
        let policy = |entry_mode| VoiceChannelPolicy { entry_mode, ..Default::default() };
        assert_eq!(effective_speakers(&policy(VoiceEntryMode::Open)), ListenOnlySpeakers::Admins);
        assert_eq!(effective_speakers(&policy(VoiceEntryMode::ListenOnly)), ListenOnlySpeakers::Owner);

        let made = merge_from_value(&policy(VoiceEntryMode::Open), &json!({"entryMode": "listen_only"})).unwrap();
        assert_eq!(made.listen_only_speakers, Some(ListenOnlySpeakers::Admins));
        let resent = merge_from_value(&policy(VoiceEntryMode::ListenOnly), &json!({"entryMode": "listen_only"})).unwrap();
        assert_eq!(resent.listen_only_speakers, None);
        let kept = VoiceChannelPolicy { listen_only_speakers: Some(ListenOnlySpeakers::Owner), ..Default::default() };
        let kept = merge_from_value(&kept, &json!({"entryMode": "listen_only"})).unwrap();
        assert_eq!(kept.listen_only_speakers, Some(ListenOnlySpeakers::Owner));
        for bad in [json!("everyone"), json!(null), json!(1)] {
            assert!(merge_from_value(&kept, &json!({ "listenOnlySpeakers": bad })).is_err());
        }
    }

    #[test]
    fn an_unknown_or_unreadable_speaker_choice_opens_no_room() {
        for bad in [r#"{"channels":{"voice":"everyone"}}"#, "{broken", "{}", "[]", ""] {
            let (root, dir) = fresh_dir();
            std::fs::write(root.join(SPEAKERS_FILE), bad).unwrap();
            assert!(get(&dir, "voice").is_err(), "{bad}");
            assert!(get(&dir, "another").is_err(), "{bad}");
            let _ = std::fs::remove_dir_all(root);
        }
        let (root, dir) = fresh_dir();
        std::fs::write(store_path(&dir), r#"{"channels":{"voice":{"listenOnlySpeakers":"everyone"}}}"#).unwrap();
        assert!(get(&dir, "voice").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    /// Going back to the version before this setting and forward again: that
    /// version reads and rewrites `voice_policies.json` with its own fields only.
    #[test]
    fn speaker_choices_survive_a_save_by_the_previous_version() {
        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OldPolicy {
            #[serde(default, skip_serializing_if = "Option::is_none")]
            bitrate_mode: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            user_limit: Option<u32>,
            #[serde(default)]
            force_solo: bool,
            #[serde(default)]
            entry_mode: VoiceEntryMode,
        }
        #[derive(Serialize, Deserialize)]
        struct OldFile { channels: HashMap<String, OldPolicy> }

        let (root, dir) = fresh_dir();
        update_from_value(&dir, "strict", &json!({"entryMode": "open", "listenOnlySpeakers": "owner"})).unwrap();
        update_from_value(&dir, "loose", &json!({"entryMode": "listen_only", "listenOnlySpeakers": "moderators"})).unwrap();
        let path = store_path(&dir);
        assert!(!std::fs::read_to_string(&path).unwrap().contains("listenOnlySpeakers"));
        let mut old: OldFile = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        // The old version still knows the room is listen-only, for everybody.
        assert_eq!(old.channels["loose"].entry_mode, VoiceEntryMode::ListenOnly);
        old.channels.get_mut("loose").unwrap().user_limit = Some(5);
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        clear_cache_for_tests(&dir);
        let loose = get(&dir, "loose").unwrap();
        assert_eq!((loose.user_limit, effective_speakers(&loose)), (Some(5), ListenOnlySpeakers::Moderators));
        assert_eq!(effective_speakers(&get(&dir, "strict").unwrap()), ListenOnlySpeakers::Owner);

        remove(&dir, "strict").unwrap();
        clear_cache_for_tests(&dir);
        assert_eq!(get(&dir, "strict").unwrap(), VoiceChannelPolicy::default());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_save_that_fails_leaves_no_speaker_choice_behind() {
        let (root, dir) = fresh_dir();
        update_from_value(&dir, "voice", &json!({"entryMode": "listen_only", "listenOnlySpeakers": "owner"})).unwrap();
        let path = store_path(&dir);
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(update_from_value(&dir, "voice", &json!({"listenOnlySpeakers": "moderators"})).is_err());
        let saved: SpeakersFile = read_file(&root.join(SPEAKERS_FILE)).unwrap();
        assert_eq!(saved.channels["voice"], ListenOnlySpeakers::Owner);
        let _ = std::fs::remove_dir_all(root);
    }
}
