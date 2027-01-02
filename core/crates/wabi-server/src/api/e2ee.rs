//! Experimental private-room encryption registry.
//!
//! The server never receives room keys or device private keys. It stores only
//! public device identity keys, room epoch metadata and room keys wrapped to
//! participant devices. Message bodies remain opaque `wabi-e2ee-v1:` envelopes.
//! This is deliberately separate from WabiDB at-rest encryption: possession of
//! server data + server-held keys must not be sufficient to recover plaintext.
//!
//! It is in the database as documents of the server's own (`server_notes`): one for the
//! devices of each account, and for each room one for its keys, one for its mode and one
//! for the agreement to albums. When one of them cannot be read, whatever depends on it
//! is refused.

use axum::{
    extract::{Path, State},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Arc,
};

use crate::{
    auth_extractor::AuthUser, error::{AppError, Result}, moved_files::{Documents, MovedFile}, state::AppState,
};
use wabidb::{
    domain::Channel,
    engine::wabi_store::WabiStore,
    projections::{
        channels::ChannelProjection, messages::MessagesProjection, query::{ChannelsFilter, QueryableProjection},
        server_notes::{self, ALBUM_AGREEMENTS, ENCRYPTED_ROOMS, ENCRYPTION_DEVICES, NEW_ROOM_MODES},
    },
    store::ProjectionState,
};

pub const MESSAGE_PREFIX: &str = "wabi-e2ee-v1:";
const MAX_DEVICES_PER_USER: usize = 8;
/// Every field has the length of its kind of key (`frontend/src/lib/e2ee.ts`): 88 characters the
/// longest. This leaves room for another kind. What is stored already is never measured.
const MAX_KEY_FIELD: usize = 256;
const MAX_SALT: usize = 128;
/// Everybody who sends a message reads this list, and a removed device stays in it, because its
/// key still checks old messages.
const NEW_DEVICES_AN_HOUR: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBundle {
    pub user_id: i64,
    pub device_id: String,
    pub label: Option<String>,
    pub encryption_public_key: String,
    pub signing_public_key: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappedRoomKey {
    pub recipient_user_id: i64,
    pub recipient_device_id: String,
    pub ephemeral_public_key: String,
    pub salt: String,
    pub iv: String,
    pub ciphertext: String,
    pub sender_device_id: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomState {
    pub channel_id: String,
    pub enabled: bool,
    pub epoch: u64,
    pub membership_revision: u64,
    pub enabled_by_user_id: i64,
    pub enabled_at: String,
    pub rekeyed_at: String,
    pub envelopes: Vec<WrappedRoomKey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum NewRoomMode {
    PendingEncryption,
    ServerReadable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewRoomPolicy {
    mode: NewRoomMode,
    created_at: String,
    chosen_by_user_id: Option<i64>,
    #[serde(default)]
    consenting_user_ids: BTreeSet<i64>,
}

impl NewRoomPolicy {
    fn pending() -> Self {
        Self {
            mode: NewRoomMode::PendingEncryption,
            created_at: chrono::Utc::now().to_rfc3339(),
            chosen_by_user_id: None,
            consenting_user_ids: BTreeSet::new(),
        }
    }
}

/// What is known about some rooms and the devices of some accounts. Versions before
/// layout 3 of the database had all of it in one file of this form.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct E2eeData {
    devices: Vec<DeviceBundle>,
    rooms: HashMap<String, RoomState>,
    // Old rooms without an entry retain their existing server-readable mode.
    #[serde(default)]
    new_room_policies: HashMap<String, NewRoomPolicy>,
    // Who agreed that albums in a conversation are stored server-readable,
    // by channel. Albums open in an encrypted or pending room only while
    // every current member is listed; a member may withdraw at any time.
    #[serde(default)]
    album_agreements: HashMap<String, BTreeSet<i64>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterDeviceInput {
    device_id: String,
    label: Option<String>,
    encryption_public_key: String,
    signing_public_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRoomInput {
    sender_device_id: String,
    epoch: u64,
    membership_revision: String,
    envelopes: Vec<WrappedRoomKey>,
    /// The AI accounts the person was told get no key, when turning encryption on.
    #[serde(default)]
    without_ai_account_user_ids: BTreeSet<i64>,
}

/// Exactly the fields the shipped client signs (`frontend/src/lib/e2ee.ts`).
/// Extra fields (a readable "preview", "plaintext", ...) are refused, never
/// stored beside the ciphertext.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageEnvelope {
    pub v: u8,
    pub room: String,
    pub epoch: u64,
    pub membership_revision: String,
    pub sender_device_id: String,
    pub iv: String,
    pub ciphertext: String,
    pub signature: String,
}

const REGISTRY_UNAVAILABLE: &str = "Encryption state could not be read. Sending and key changes are paused; ask the operator to restore the encryption registry.";

fn unavailable(_: wabidb::error::WabiError) -> AppError {
    // The error can quote a value.
    tracing::error!("the encryption registry cannot be read");
    AppError::Internal(REGISTRY_UNAVAILABLE.into())
}

/// What is known about this room, and the devices of these accounts.
fn read_data(state: &AppState, channel_id: Option<&str>, accounts: &BTreeSet<i64>) -> Result<E2eeData> {
    read_from(state.wdb.engine().projection_state(), channel_id, accounts).map_err(unavailable)
}

fn read_room(state: &AppState, channel_id: &str) -> Result<E2eeData> {
    read_data(state, Some(channel_id), &BTreeSet::new())
}

fn read_from(tables: &ProjectionState, channel_id: Option<&str>, accounts: &BTreeSet<i64>) -> wabidb::error::Result<E2eeData> {
    let mut data = E2eeData::default();
    if let Some(id) = channel_id {
        data.rooms.extend(server_notes::get(tables, ENCRYPTED_ROOMS, id)?.map(|room| (id.to_owned(), room)));
        data.new_room_policies.extend(server_notes::get(tables, NEW_ROOM_MODES, id)?.map(|mode| (id.to_owned(), mode)));
        data.album_agreements.extend(server_notes::get(tables, ALBUM_AGREEMENTS, id)?.map(|agreed| (id.to_owned(), agreed)));
    }
    for account in accounts {
        data.devices.extend(server_notes::get::<Vec<DeviceBundle>>(tables, ENCRYPTION_DEVICES, &account.to_string())?.into_iter().flatten());
    }
    // In the order in which they came.
    data.devices.sort_by(|one, other| one.created_at.cmp(&other.created_at));
    Ok(data)
}

/// The documents in which this is stored.
fn documents(data: &E2eeData) -> Documents {
    let mut devices: BTreeMap<i64, Vec<&DeviceBundle>> = BTreeMap::new();
    for device in &data.devices {
        devices.entry(device.user_id).or_default().push(device);
    }
    let mut all = Documents::new();
    all.extend(devices.into_iter().map(|(account, devices)| ((ENCRYPTION_DEVICES, account.to_string()), json!(devices))));
    all.extend(data.rooms.iter().map(|(id, room)| ((ENCRYPTED_ROOMS, id.clone()), json!(room))));
    all.extend(data.new_room_policies.iter().map(|(id, mode)| ((NEW_ROOM_MODES, id.clone()), json!(mode))));
    all.extend(data.album_agreements.iter().map(|(id, agreed)| ((ALBUM_AGREEMENTS, id.clone()), json!(agreed))));
    all
}

pub(crate) const OLD_FILE: MovedFile = MovedFile {
    name: "e2ee_state.json",
    lists: &[ENCRYPTION_DEVICES, ENCRYPTED_ROOMS, NEW_ROOM_MODES, ALBUM_AGREEMENTS],
    read: |bytes| Ok(documents(&crate::sidecar_store::from_object(bytes)?)),
    write: |tables| {
        let mut devices: Vec<DeviceBundle> = server_notes::all::<Vec<_>>(tables, ENCRYPTION_DEVICES)?.into_values().flatten().collect();
        devices.sort_by(|one, other| one.created_at.cmp(&other.created_at));
        let data = E2eeData {
            devices,
            rooms: server_notes::all(tables, ENCRYPTED_ROOMS)?.into_iter().collect(),
            new_room_policies: server_notes::all(tables, NEW_ROOM_MODES)?.into_iter().collect(),
            album_agreements: server_notes::all(tables, ALBUM_AGREEMENTS)?.into_iter().collect(),
        };
        Ok(serde_json::to_vec_pretty(&data).expect("JSON"))
    },
    // Without the file the rooms would take readable text again.
    is_missed: |tables| {
        for room in conversations(tables)? {
            if has_ciphertext(tables, &room)? {
                return Ok(true);
            }
        }
        Ok(false)
    },
    right_when: "no private chat was ever encrypted here",
    complete: close_doubtful_rooms,
};

/// The DMs and groups.
pub(crate) fn conversations(tables: &ProjectionState) -> wabidb::error::Result<Vec<Channel>> {
    let mut rooms = ChannelProjection.query(tables, &ChannelsFilter::default())?;
    rooms.retain(|room| room.is_active && crate::channel_access::is_conversation(room.channel_kind));
    Ok(rooms)
}

/// An encrypted message is stored there, so the room was encrypted.
fn has_ciphertext(tables: &ProjectionState, room: &Channel) -> wabidb::error::Result<bool> {
    MessagesProjection::has_text_beginning_with(tables, &room.channel_id, MESSAGE_PREFIX)
}

/// Since 26 September 2026 every new DM and group has a mode from its first moment on.
const MODES_SINCE_MICROS: i64 = 1_790_380_800_000_000;

/// A file that was lost says nothing about any room, and neither does the one that the next
/// app made older versions write in its place. Rooms that it does not name would take
/// readable text. So a room that it should name waits for encryption again, as a new one
/// does. Rooms from before each one had a mode were readable, and they stay so, unless a
/// version ran here that had the file, and it is gone.
fn close_doubtful_rooms(tables: &ProjectionState, documents: &mut Documents, is_lost: bool) -> wabidb::error::Result<Option<String>> {
    let mut closed = 0;
    for room in conversations(tables)? {
        let of = |list| (list, room.channel_id.clone());
        if documents.contains_key(&of(ENCRYPTED_ROOMS)) {
            continue;
        }
        let should_be_named = is_lost || room.created_at_micros >= MODES_SINCE_MICROS;
        if should_be_named && !documents.contains_key(&of(NEW_ROOM_MODES)) || has_ciphertext(tables, &room)? {
            documents.insert(of(NEW_ROOM_MODES), json!(NewRoomPolicy::pending()));
            closed += 1;
        }
    }
    Ok((closed > 0).then(|| format!(
        "e2ee_state.json does not say how messages are sent in {closed} private chats, so these wait for encryption again, as new ones do. \
         Nothing has to be lost for that: a server on plain http may never have had this file. Where the app cannot turn encryption on, \
         people choose readable messages once. AIs and bots are silent there until everybody in the chat has chosen. A chat that was \
         encrypted before can stop working on devices that know it, so if there is a backup with this file, put back its whole data folder"
    )))
}

pub(super) fn room_is_enabled(state: &AppState, channel_id: &str) -> Result<bool> {
    Ok(read_room(state, channel_id)?.rooms.get(channel_id).is_some_and(|room| room.enabled))
}

pub(super) fn room_blocks_server_content(state: &AppState, channel_id: &str) -> Result<bool> {
    let data = read_room(state, channel_id)?;
    Ok(data.rooms.get(channel_id).is_some_and(|room| room.enabled)
        || data.new_room_policies.get(channel_id).is_some_and(|policy| policy.mode == NewRoomMode::PendingEncryption))
}

/// Called before a newly-created DM/group is made visible in WabiDB. An
/// orphaned policy after a failed create is harmless; the opposite ordering
/// could briefly accept a plaintext message in a new private room.
pub(crate) async fn mark_new_room_pending(state: &AppState, channel_id: &str, by: i64) -> Result<()> {
    change_room(state, "new_private_room", by, channel_id, |data| {
        if !data.rooms.contains_key(channel_id) {
            data.new_room_policies.insert(channel_id.to_string(), NewRoomPolicy::pending());
        }
        Ok(())
    }).await
}

/// A new private chat of a member with their own AI, which the server has to
/// read. The member agreed to that on the Allow page, so theirs is the consent.
/// A mode the chat already has is kept, also a pending one. True when this
/// gave it its mode.
pub(crate) async fn mark_new_room_readable(state: &AppState, channel_id: &str, member: i64) -> Result<bool> {
    change_room(state, "new_private_room", member, channel_id, |data| {
        if data.rooms.contains_key(channel_id) || data.new_room_policies.contains_key(channel_id) {
            return Ok(false);
        }
        data.new_room_policies.insert(channel_id.to_string(), NewRoomPolicy {
            mode: NewRoomMode::ServerReadable,
            created_at: chrono::Utc::now().to_rfc3339(),
            chosen_by_user_id: Some(member),
            consenting_user_ids: BTreeSet::from([member]),
        });
        Ok(true)
    }).await
}

/// True when a private chat with this id has been there. Its mode stays after
/// it is deleted.
pub(super) fn room_was_known(state: &AppState, channel_id: &str) -> Result<bool> {
    let data = read_room(state, channel_id)?;
    Ok(data.rooms.contains_key(channel_id) || data.new_room_policies.contains_key(channel_id))
}

/// Undo a `mark_new_room_readable` that answered true, for a chat that could
/// not be made.
pub(super) async fn forget_new_room(state: &AppState, channel_id: &str) -> Result<()> {
    change_room(state, "forget_new_private_room", 0, channel_id, |data| {
        data.new_room_policies.remove(channel_id);
        Ok(())
    }).await
}

/// One change of what is known about a room.
async fn change_room<T>(state: &AppState, name: &str, by: i64, channel_id: &str, f: impl FnOnce(&mut E2eeData) -> Result<T>) -> Result<T> {
    mutate_data(state, name, by, Some(channel_id), &BTreeSet::new(), f).await
}

/// One change: read what is known about the room and the devices of these accounts, let
/// `f` decide, and save what it changed, all of it together. One change after the other.
async fn mutate_data<T>(
    state: &AppState, name: &str, by: i64, channel_id: Option<&str>, accounts: &BTreeSet<i64>,
    f: impl FnOnce(&mut E2eeData) -> Result<T>,
) -> Result<T> {
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _this_one = ONE_AT_A_TIME.lock().await;
    let mut data = read_data(state, channel_id, accounts)?;
    let mut before = documents(&data);
    let out = f(&mut data)?;
    let mut changes = Vec::new();
    for ((list, key), document) in documents(&data) {
        if before.remove(&(list, key.clone())).as_ref() != Some(&document) {
            changes.push(server_notes::set(list, &key, document));
        }
    }
    changes.extend(before.into_keys().map(|(list, key)| server_notes::remove(list, &key)));
    state.wdb.save_notes(u64::try_from(by).unwrap_or(0), name, changes).await?;
    Ok(out)
}

/// The agreement to readable albums ends with an erased DM.
pub(crate) async fn forget_albums_agreement(state: &AppState, channel_id: &str) -> Result<()> {
    change_room(state, "forget_albums_agreement", 0, channel_id, |data| {
        data.album_agreements.remove(channel_id);
        Ok(())
    }).await
}

fn valid_device_id(value: &str) -> bool {
    let len = value.len();
    (8..=128).contains(&len)
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn valid_key(value: &str) -> bool {
    (40..=MAX_KEY_FIELD).contains(&value.len())
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_'))
}

fn clean_label(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().chars().take(80).collect::<String>()).filter(|s| !s.is_empty())
}

fn active_devices<'a>(data: &'a E2eeData, user_ids: &BTreeSet<i64>) -> Vec<&'a DeviceBundle> {
    data.devices.iter().filter(|d| d.revoked_at.is_none() && user_ids.contains(&d.user_id)).collect()
}

fn device_pairs<'a>(items: impl IntoIterator<Item = &'a DeviceBundle>) -> BTreeSet<(i64, String)> {
    items.into_iter().map(|d| (d.user_id, d.device_id.clone())).collect()
}

fn envelope_pairs(items: &[WrappedRoomKey]) -> BTreeSet<(i64, String)> {
    items.iter().map(|e| (e.recipient_user_id, e.recipient_device_id.clone())).collect()
}

async fn private_room_members(state: &AppState, user_id: i64, channel_id: &str) -> Result<(BTreeSet<i64>, u64)> {
    if user_id <= 0 { return Err(AppError::Forbidden("Registered account required for E2EE".into())); }
    crate::channel_access::require_access(state, user_id, channel_id).await?;
    let channel = state.wdb.get_channel(channel_id).await?
        .ok_or_else(|| AppError::NotFound("Conversation not found".into()))?;
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Err(AppError::BadRequest("E2EE v1 is limited to DMs and private groups".into()));
    }
    let members = state.wdb.list_channel_members(channel_id).await?;
    let ids: BTreeSet<i64> = members.into_iter().filter_map(|m| i64::try_from(m.user_id).ok()).collect();
    if !ids.contains(&user_id) { return Err(AppError::Forbidden("Conversation membership required".into())); }
    let revision = wabidb::projections::channel_members::ChannelMembersProjection::revision(
        &state.wdb.engine().projection_state(), channel_id,
    )?;
    Ok((ids, revision))
}

/// The members of a conversation, told apart: people, whose devices get the room
/// key, and AI accounts, which stay members and never get one. A device that an AI
/// account registered before that was refused is still stored; leaving the account
/// out here leaves it out everywhere. Reads memory, also while a credential is held.
async fn split_ai_accounts(state: &AppState, members: &BTreeSet<i64>) -> (BTreeSet<i64>, BTreeSet<i64>) {
    let (mut people, mut ai_accounts) = (BTreeSet::new(), BTreeSet::new());
    for member in members {
        let is_ai = u64::try_from(*member).is_ok_and(|id| id > 0) && state.bot_registry.is_bot(*member as u64).await;
        if is_ai { ai_accounts.insert(*member) } else { people.insert(*member) };
    }
    (people, ai_accounts)
}

/// Who still needs a device before the room gets a new key. AI accounts never do in
/// a room that is encrypted already. Before that they are named here as well: apps
/// turn encryption on by themselves once nobody is missing, and a chat with an AI in
/// it is only encrypted by somebody who was told that the AI is shut out (`leave_out`).
fn members_without_device(devices: &[&DeviceBundle], people: &BTreeSet<i64>, ai_accounts: &BTreeSet<i64>, leave_out: bool) -> Vec<i64> {
    people.iter().filter(|uid| !devices.iter().any(|d| d.user_id == **uid))
        .chain(ai_accounts.iter().filter(|_| !leave_out))
        .copied().collect()
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/devices", axum::routing::get(list_my_devices).post(register_device))
        .route("/devices/{device_id}", axum::routing::delete(revoke_device))
        .route("/channels/{channel_id}", axum::routing::get(room_status))
        .route("/channels/{channel_id}/enable", axum::routing::post(enable_room))
        .route("/channels/{channel_id}/rekey", axum::routing::post(rekey_room))
        .route("/channels/{channel_id}/allow-server-readable", axum::routing::post(allow_server_readable))
        .route("/channels/{channel_id}/albums-agreement", axum::routing::post(set_albums_agreement))
        .with_state(state)
}

async fn list_my_devices(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    if auth.is_guest { return Err(AppError::Forbidden("Guests cannot register E2EE devices".into())); }
    let data = read_data(&state, None, &BTreeSet::from([auth.user_id]))?;
    Ok(Json(json!({ "devices": data.devices })))
}

async fn register_device(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(mut input): Json<RegisterDeviceInput>,
) -> Result<Json<serde_json::Value>> {
    if auth.is_guest {
        return Err(AppError::Forbidden(
            "Guests cannot register E2EE devices".into(),
        ));
    }
    // Clients wrap room keys for the devices listed here without anybody
    // choosing each one, so a bot's device would read a room nobody gave it.
    // A bot account without its key is refused by the extractor already.
    if auth.is_bot {
        return Err(AppError::Forbidden(
            "AI accounts cannot register encryption devices".into(),
        ));
    }
    input.device_id = input.device_id.trim().to_string();
    input.encryption_public_key = input.encryption_public_key.trim().to_string();
    input.signing_public_key = input.signing_public_key.trim().to_string();
    if !valid_device_id(&input.device_id)
        || !valid_key(&input.encryption_public_key)
        || !valid_key(&input.signing_public_key)
    {
        return Err(AppError::BadRequest("Invalid E2EE device bundle".into()));
    }
    let admission = auth.admit_current(&state).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
    let now = chrono::Utc::now().to_rfc3339();
    let hour_ago = chrono::Utc::now() - chrono::Duration::hours(1);
    let mine = BTreeSet::from([auth.user_id]);
    let device = mutate_data(&state, "register_encryption_device", auth.user_id, None, &mine, |data| {
        if let Some(existing) = data.devices.iter_mut().find(|d| d.user_id == auth.user_id && d.device_id == input.device_id) {
            if existing.encryption_public_key != input.encryption_public_key || existing.signing_public_key != input.signing_public_key {
                return Err(AppError::Conflict("This device ID is already pinned to different public keys. Create a new device identity instead of replacing it silently.".into()));
            }
            if existing.revoked_at.is_some() {
                return Err(AppError::Conflict("This device identity was revoked and cannot be silently restored. Create a new device identity.".into()));
            }
            existing.label = clean_label(input.label.clone());
            // To the hour is enough: an app says this at every start, and each change is saved.
            if chrono::DateTime::parse_from_rfc3339(&existing.last_seen_at).map_or(true, |at| at < hour_ago) {
                existing.last_seen_at = now.clone();
            }
            return Ok(existing.clone());
        }
        let active_count = data.devices.iter().filter(|d| d.user_id == auth.user_id && d.revoked_at.is_none()).count();
        if active_count >= MAX_DEVICES_PER_USER {
            return Err(AppError::BadRequest(format!("E2EE devices are limited to {MAX_DEVICES_PER_USER} active devices per account")));
        }
        let new = data.devices.iter().filter(|d| d.user_id == auth.user_id
            && chrono::DateTime::parse_from_rfc3339(&d.created_at).is_ok_and(|at| at > hour_ago)).count();
        if new >= NEW_DEVICES_AN_HOUR {
            return Err(AppError::BadRequest(format!("An account can add {NEW_DEVICES_AN_HOUR} E2EE devices in an hour. Wait a while, then try again")));
        }
        let bundle = DeviceBundle {
            user_id: auth.user_id,
            device_id: input.device_id.clone(),
            label: clean_label(input.label.clone()),
            encryption_public_key: input.encryption_public_key.clone(),
            signing_public_key: input.signing_public_key.clone(),
            created_at: now.clone(),
            last_seen_at: now.clone(),
            revoked_at: None,
        };
        data.devices.push(bundle.clone());
        Ok(bundle)
    }).await?;
    Ok(Json(json!({ "device": device })))
    }).await
}

async fn revoke_device(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(device_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    if auth.is_guest {
        return Err(AppError::Forbidden(
            "Guests do not have E2EE devices".into(),
        ));
    }
    let admission = auth.admit_current(&state).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let now = chrono::Utc::now().to_rfc3339();
            let mine = BTreeSet::from([auth.user_id]);
            mutate_data(&state, "revoke_encryption_device", auth.user_id, None, &mine, |data| {
                let device = data
                    .devices
                    .iter_mut()
                    .find(|d| d.user_id == auth.user_id && d.device_id == device_id)
                    .ok_or_else(|| AppError::NotFound("E2EE device not found".into()))?;
                if device.revoked_at.is_none() {
                    device.revoked_at = Some(now.clone());
                }
                Ok(())
            }).await?;
            Ok(Json(
                json!({ "success": true, "deviceId": device_id, "rekeyRequired": true }),
            ))
        })
        .await
}

async fn room_status(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests cannot use E2EE rooms".into()));
    }
    let (members, current_revision) =
        private_room_members(&state, auth.user_id, &channel_id).await?;
    let (people, ai_accounts) = split_ai_accounts(&state, &members).await;
    let data = read_data(&state, Some(&channel_id), &people)?;
    let devices = active_devices(&data, &people);
    let encrypted = data.rooms.get(&channel_id).is_some_and(|r| r.enabled);
    let missing_user_ids = members_without_device(&devices, &people, &ai_accounts, encrypted);
    let room = data.rooms.get(&channel_id).filter(|r| r.enabled).cloned();
    let mode = data
        .new_room_policies
        .get(&channel_id)
        .map(|policy| policy.mode);
    let server_readable_allowed_by_me =
        data.new_room_policies
            .get(&channel_id)
            .is_some_and(|policy| {
                policy.mode == NewRoomMode::ServerReadable
                    && policy.consenting_user_ids.contains(&auth.user_id)
            });
    let albums_agreed_user_ids: Vec<i64> = data
        .album_agreements
        .get(&channel_id)
        .map(|agreed| agreed.intersection(&members).copied().collect())
        .unwrap_or_default();
    let albums_agreed = ai_accounts.is_empty() && albums_agreed_by_all(&data, &channel_id, &members);
    let expected = device_pairs(devices.iter().copied());
    let actual = room
        .as_ref()
        .map(|r| envelope_pairs(&r.envelopes))
        .unwrap_or_default();
    let needs_rekey = room
        .as_ref()
        .is_some_and(|r| r.membership_revision != current_revision || expected != actual);
    let my_envelopes: Vec<WrappedRoomKey> = room
        .as_ref()
        .map(|r| {
            r.envelopes
                .iter()
                // An AI account is not handed a key it was given before, either.
                .filter(|e| e.recipient_user_id == auth.user_id && !auth.is_bot)
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "enabled": room.is_some(),
        "pendingDefault": room.is_none() && mode == Some(NewRoomMode::PendingEncryption),
        "serverReadableSelected": room.is_none() && mode == Some(NewRoomMode::ServerReadable),
        "serverReadableAllowedByMe": server_readable_allowed_by_me,
        "albumsAgreed": albums_agreed,
        "albumsAgreedByMe": albums_agreed_user_ids.contains(&auth.user_id),
        "albumsAgreedUserIds": albums_agreed_user_ids,
        "memberUserIds": members.iter().copied().collect::<Vec<i64>>(),
        "epoch": room.as_ref().map(|r| r.epoch).unwrap_or(0),
        "membershipRevision": room.as_ref().map(|r| r.membership_revision.to_string()).unwrap_or_else(|| current_revision.to_string()),
        "currentMembershipRevision": current_revision.to_string(),
        "needsRekey": needs_rekey,
        "devices": devices,
        "missingUserIds": missing_user_ids,
        // Members who get no key: the app says that they cannot read here.
        "aiAccountUserIds": ai_accounts,
        "keyEnvelopes": my_envelopes,
        "downgradeAllowed": false,
    })))
}

async fn allow_server_readable(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            if auth.is_guest {
                return Err(AppError::Forbidden(
                    "Guests cannot choose server-readable mode for this conversation".into(),
                ));
            }
            // A bot has no device of its own to confirm the choice on; its
            // posts follow the human members' choices instead.
            if auth.is_bot {
                return Err(AppError::Forbidden(
                    "Bots cannot choose server-readable mode for this conversation".into(),
                ));
            }
            private_room_members(&state, auth.user_id, &channel_id).await?;
            crate::channel_access::require_unrestricted(&state, auth.user_id, &channel_id).await?;
            // Serialize the explicit choice with messages and room enable/rekey. Once
            // encryption is enabled, this endpoint can never downgrade it.
            let _policy_guard = state.retention_policy_lock.write().await;
            change_room(&state, "allow_readable_messages", auth.user_id, &channel_id, |data| {
                if data.rooms.get(&channel_id).is_some_and(|room| room.enabled) {
                    return Err(AppError::Conflict(
                        "This conversation is already encrypted and cannot be downgraded".into(),
                    ));
                }
                let policy = data.new_room_policies.get_mut(&channel_id).ok_or_else(|| {
                    AppError::BadRequest(
                        "This conversation uses the earlier server-readable policy".into(),
                    )
                })?;
                if policy.mode == NewRoomMode::PendingEncryption {
                    policy.mode = NewRoomMode::ServerReadable;
                    policy.chosen_by_user_id = Some(auth.user_id);
                }
                policy.consenting_user_ids.insert(auth.user_id);
                Ok(())
            }).await?;
            Ok(Json(json!({ "serverReadableSelected": true })))
        })
        .await
}

/// Every current member agreed that this conversation's albums are stored
/// server-readable. A member who joins later is not listed, so albums close
/// again until that member agrees too.
fn albums_agreed_by_all(data: &E2eeData, channel_id: &str, members: &BTreeSet<i64>) -> bool {
    !members.is_empty()
        && data
            .album_agreements
            .get(channel_id)
            .is_some_and(|agreed| members.iter().all(|member| agreed.contains(member)))
}

#[derive(Debug, Deserialize)]
struct AlbumsAgreementInput {
    agree: bool,
}

/// A member's own agreement (or withdrawal) that albums in this conversation
/// are stored server-readable. It never changes how messages are sent, and it
/// speaks only for the caller.
async fn set_albums_agreement(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(input): Json<AlbumsAgreementInput>,
) -> Result<Json<serde_json::Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            if auth.is_guest {
                return Err(AppError::Forbidden(
                    "Guests cannot agree to albums in a private conversation".into(),
                ));
            }
            if auth.is_bot {
                return Err(AppError::Forbidden(
                    "AI accounts cannot agree to albums in a private conversation".into(),
                ));
            }
            let (members, _) = private_room_members(&state, auth.user_id, &channel_id).await?;
            // Taking one's own agreement back stays open.
            if input.agree {
                crate::channel_access::require_unrestricted(&state, auth.user_id, &channel_id).await?;
            }
            let (_, ai_accounts) = split_ai_accounts(&state, &members).await;
            // Serialized with album writes, which read the agreement under the same lock.
            let _policy_guard = state.retention_policy_lock.write().await;
            let agreed = change_room(&state, "agree_to_albums", auth.user_id, &channel_id, |data| {
                let entry = data.album_agreements.entry(channel_id.clone()).or_default();
                if input.agree {
                    entry.insert(auth.user_id);
                } else {
                    entry.remove(&auth.user_id);
                }
                if entry.is_empty() {
                    data.album_agreements.remove(&channel_id);
                }
                Ok(ai_accounts.is_empty() && albums_agreed_by_all(data, &channel_id, &members))
            }).await?;
            drop(_policy_guard);
            if let Some(io) = state.socket_io() {
                let _ = io
                    .to(channel_id.clone())
                    .emit("e2ee-room-updated", &json!({ "channelId": channel_id, "albumsAgreed": agreed }))
                    .await;
            }
            Ok(Json(json!({ "albumsAgreedByMe": input.agree, "albumsAgreed": agreed })))
        })
        .await
}

fn validate_wrapped_key(envelope: &WrappedRoomKey, sender_device_id: &str) -> bool {
    envelope.sender_device_id == sender_device_id
        && valid_device_id(&envelope.recipient_device_id)
        && valid_device_id(&envelope.sender_device_id)
        && valid_key(&envelope.ephemeral_public_key)
        && !envelope.salt.is_empty() && envelope.salt.len() <= MAX_SALT
        && !envelope.iv.is_empty() && envelope.iv.len() <= MAX_SALT
        && !envelope.ciphertext.is_empty() && envelope.ciphertext.len() <= MAX_KEY_FIELD
        && !envelope.signature.is_empty() && envelope.signature.len() <= MAX_KEY_FIELD
}

/// What the keys take in the registry.
fn stored_bytes(envelopes: &[WrappedRoomKey]) -> usize {
    envelopes.iter().map(|envelope| 300 + envelope.recipient_device_id.len() + envelope.ephemeral_public_key.len() + envelope.salt.len()
        + envelope.iv.len() + envelope.ciphertext.len() + envelope.sender_device_id.len() + envelope.signature.len()).sum()
}

async fn set_room(
    state: Arc<AppState>,
    auth: AuthUser,
    channel_id: String,
    input: SetRoomInput,
    rekey: bool,
) -> Result<RoomState> {
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests cannot enable E2EE".into()));
    }
    if auth.is_bot {
        return Err(AppError::Forbidden("AI accounts cannot turn on encryption or change its keys".into()));
    }
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
    let _policy_guard = state.retention_policy_lock.write().await;
    let (members, current_revision) = private_room_members(&state, auth.user_id, &channel_id).await?;
    crate::channel_access::require_unrestricted(&state, auth.user_id, &channel_id).await?;
    let requested_revision = input.membership_revision.parse::<u64>()
        .map_err(|_| AppError::BadRequest("Invalid E2EE membership revision".into()))?;
    if requested_revision != current_revision {
        return Err(AppError::Conflict("Conversation membership changed. Refresh participants and rekey before sending encrypted messages.".into()));
    }
    crate::writing_limits::admit_keys(&state, auth.user_id, stored_bytes(&input.envelopes)).await?;
    let now = chrono::Utc::now().to_rfc3339();
    let (people, ai_accounts) = split_ai_accounts(&state, &members).await;
    let room = mutate_data(&state, "set_room_keys", auth.user_id, Some(&channel_id), &people, |data| {
        let devices: Vec<&DeviceBundle> = active_devices(data, &people);
        // With one person left the room would be encrypted for nobody else, so there an
        // AI is waited for as before: that chat goes on by the person's own choice.
        let told = people.len() > 1 && input.without_ai_account_user_ids == ai_accounts;
        let missing = members_without_device(&devices, &people, &ai_accounts, rekey || told);
        if !missing.is_empty() {
            return Err(AppError::Conflict(format!("Every participant needs an E2EE device before this room can be encrypted. Missing user IDs: {}", missing.iter().map(ToString::to_string).collect::<Vec<_>>().join(", "))));
        }
        let sender = data.devices.iter().find(|d| d.user_id == auth.user_id && d.device_id == input.sender_device_id && d.revoked_at.is_none())
            .ok_or_else(|| AppError::Forbidden("The sender E2EE device is not registered to this account".into()))?;
        let _ = sender;
        if input.envelopes.len() != devices.len() || input.envelopes.iter().any(|e| !validate_wrapped_key(e, &input.sender_device_id)) {
            return Err(AppError::BadRequest("Invalid or incomplete wrapped room-key set".into()));
        }
        let expected = device_pairs(devices.iter().copied());
        let actual = envelope_pairs(&input.envelopes);
        if expected != actual {
            return Err(AppError::Conflict("Room keys must be wrapped to every active participant device, with no extra recipients".into()));
        }
        for envelope in &input.envelopes {
            let valid_recipient = devices.iter().any(|d| d.user_id == envelope.recipient_user_id && d.device_id == envelope.recipient_device_id);
            if !valid_recipient { return Err(AppError::BadRequest("Wrapped room key names a device outside this conversation".into())); }
        }
        match data.rooms.get(&channel_id) {
            Some(existing) if !rekey => return Err(AppError::Conflict("This conversation is already E2EE. Downgrades are not supported; rotate the key instead.".into())),
            None if rekey => return Err(AppError::Conflict("E2EE is not enabled for this conversation yet".into())),
            Some(existing) if rekey && input.epoch != existing.epoch.saturating_add(1) => {
                return Err(AppError::Conflict(format!("Next E2EE epoch must be {}", existing.epoch.saturating_add(1))))
            }
            None if !rekey && input.epoch != 1 => return Err(AppError::BadRequest("The first E2EE epoch must be 1".into())),
            _ => {}
        }
        let before = data.rooms.get(&channel_id).map_or(0, |room| stored_bytes(&room.envelopes));
        crate::writing_limits::admit_more_keys(&state, auth.user_id, stored_bytes(&input.envelopes).saturating_sub(before))?;
        let enabled_at = data.rooms.get(&channel_id).map(|r| r.enabled_at.clone()).unwrap_or_else(|| now.clone());
        let next = RoomState {
            channel_id: channel_id.to_string(),
            enabled: true,
            epoch: input.epoch,
            membership_revision: current_revision,
            enabled_by_user_id: data.rooms.get(&channel_id).map(|r| r.enabled_by_user_id).unwrap_or(auth.user_id),
            enabled_at,
            rekeyed_at: now.clone(),
            envelopes: input.envelopes.clone(),
        };
        data.rooms.insert(channel_id.to_string(), next.clone());
        Ok(next)
    }).await?;
    if let Some(io) = state.socket_io() {
        let _ = io.to(channel_id.to_string()).emit("e2ee-room-updated", &json!({
            "channelId": channel_id,
            "enabled": true,
            "epoch": room.epoch,
            "membershipRevision": room.membership_revision.to_string(),
        })).await;
    }
    Ok(room)
    }).await
}

async fn enable_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(input): Json<SetRoomInput>,
) -> Result<Json<serde_json::Value>> {
    let room = set_room(state, auth, channel_id, input, false).await?;
    Ok(Json(json!({ "room": room })))
}

async fn rekey_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(input): Json<SetRoomInput>,
) -> Result<Json<serde_json::Value>> {
    let room = set_room(state, auth, channel_id, input, true).await?;
    Ok(Json(json!({ "room": room })))
}

pub fn is_ciphertext(content: &str) -> bool { content.starts_with(MESSAGE_PREFIX) }

fn parse_message(content: &str) -> Option<MessageEnvelope> {
    let raw = content.strip_prefix(MESSAGE_PREFIX)?;
    if raw.len() > 2 * 1024 * 1024 { return None; }
    serde_json::from_str(raw).ok()
}

/// The new-room policy for readable text from `user_id` in a room that is not
/// (yet) encrypted: refused while pending, and after a server-readable choice
/// refused for every sender who has not made that choice themselves.
fn new_room_plaintext_refusal(data: &E2eeData, channel_id: &str, user_id: i64) -> Option<&'static str> {
    match data.new_room_policies.get(channel_id) {
        Some(policy) if policy.mode == NewRoomMode::PendingEncryption => Some(
            "Encryption is pending for this new conversation. Wait for participants to prepare encryption, or explicitly choose server-readable messages.",
        ),
        Some(policy) if !policy.consenting_user_ids.contains(&user_id) => Some(
            "A participant chose server-readable chat. Confirm server-readable messages on your own device before sending.",
        ),
        _ => None,
    }
}

/// Features with no encrypted form (forum, wiki, albums, gallery, incidents,
/// whiteboards) store server-readable text. They follow the same boundary as a
/// plaintext chat message: refused in a room with experimental encryption
/// enabled or pending, and after a server-readable choice only accepted from
/// a sender who made that choice. Call under `retention_policy_lock`, like a
/// send; `feature` names what is unavailable, e.g. "Wiki pages".
pub(crate) fn require_server_readable_text(state: &AppState, channel_id: &str, user_id: i64, feature: &str) -> Result<()> {
    let data = read_room(state, channel_id)
        .map_err(|_| AppError::Forbidden(REGISTRY_UNAVAILABLE.into()))?;
    if data.rooms.get(channel_id).is_some_and(|room| room.enabled) {
        return Err(AppError::Forbidden(format!(
            "This conversation uses experimental encryption. {feature} store server-readable text, so they are not available here."
        )));
    }
    match new_room_plaintext_refusal(&data, channel_id, user_id) {
        Some(refusal) => Err(AppError::Forbidden(refusal.into())),
        None => Ok(()),
    }
}

/// Admission for a write of server-readable text into `channel_id`, whose
/// persisted kind the caller already loaded (`require_participation`).
/// Ordinary rooms can never be encrypted: no lock, no registry read. In a DM
/// or group the encryption-policy lock is returned and must be held through
/// the durable write, so the room cannot become encrypted in between.
pub async fn admit_readable_text<'a>(
    state: &'a AppState,
    channel: &wabidb::domain::Channel,
    user_id: i64,
    feature: &str,
) -> Result<Option<tokio::sync::RwLockReadGuard<'a, ()>>> {
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Ok(None);
    }
    let guard = state.retention_policy_lock.read().await;
    require_server_readable_text(state, &channel.channel_id, user_id, feature)?;
    Ok(Some(guard))
}

/// Admission for an album write. Albums are server-readable. In an ordinary
/// room, or a conversation that already accepts readable text from this
/// sender, they follow `admit_readable_text`. In a conversation with
/// experimental encryption enabled or pending they are accepted only while
/// every current member has agreed to server-readable albums
/// (`set_albums_agreement`) and no AI account is among them; messages there
/// stay as they are.
pub async fn admit_album_write<'a>(
    state: &'a AppState,
    channel: &wabidb::domain::Channel,
    user_id: i64,
) -> Result<Option<tokio::sync::RwLockReadGuard<'a, ()>>> {
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Ok(None);
    }
    let guard = state.retention_policy_lock.read().await;
    match require_server_readable_text(state, &channel.channel_id, user_id, "Albums") {
        Ok(()) => return Ok(Some(guard)),
        Err(AppError::Forbidden(reason)) if reason == REGISTRY_UNAVAILABLE => {
            return Err(AppError::Forbidden(reason))
        }
        Err(_) => {}
    }
    let members: BTreeSet<i64> = state
        .wdb
        .list_channel_members(&channel.channel_id)
        .await?
        .into_iter()
        .filter_map(|member| i64::try_from(member.user_id).ok())
        .collect();
    let data = read_room(state, &channel.channel_id)
        .map_err(|_| AppError::Forbidden(REGISTRY_UNAVAILABLE.into()))?;
    // An AI account would read them: here it may read nothing.
    if !split_ai_accounts(state, &members).await.1.is_empty() {
        return Err(AppError::Forbidden(
            "Albums are stored server-readable, so an AI account in this conversation could read them. They stay closed while one is here.".into(),
        ));
    }
    if members.contains(&user_id) && albums_agreed_by_all(&data, &channel.channel_id, &members) {
        return Ok(Some(guard));
    }
    Err(AppError::Forbidden(
        "Albums are stored server-readable. In this conversation they open once every member has agreed to that.".into(),
    ))
}

/// A bot cannot confirm server-readable mode on a device of its own, and the
/// server does not record who added it to a conversation. So in a new room
/// that a participant switched to server-readable, a bot may post only once
/// every current human member has made that choice themselves; while the room
/// is pending or encrypted, never. That goes for its files too. Call under
/// `retention_policy_lock`; it waits for no key (`BotRegistry::is_bot`).
pub(crate) async fn require_bot_post_allowed(state: &AppState, channel_id: &str) -> Result<()> {
    let data = read_room(state, channel_id)?;
    if data.rooms.get(channel_id).is_some_and(|room| room.enabled)
        || data.new_room_policies.get(channel_id).is_some_and(|policy| policy.mode == NewRoomMode::PendingEncryption)
    {
        return Err(AppError::BadRequest(
            "Bot sends are unavailable while private-room encryption is pending or enabled".into(),
        ));
    }
    let Some(policy) = data.new_room_policies.get(channel_id) else { return Ok(()) };
    for member in state.wdb.list_channel_members(channel_id).await? {
        let Ok(user_id) = i64::try_from(member.user_id) else { continue };
        if !state.bot_registry.is_bot(member.user_id).await && !policy.consenting_user_ids.contains(&user_id) {
            return Err(AppError::BadRequest(
                "Bots can post in this conversation only after every member has confirmed server-readable messages on their own device.".into(),
            ));
        }
    }
    Ok(())
}

/// The shape of a file the shipped client encrypted before upload
/// (`frontend/src/lib/e2ee.ts`): a random `e2ee-<uuid>.wabi` name and
/// `application/octet-stream`. Nothing about the original file is in it.
pub fn is_opaque_encrypted_upload(file_name: &str, mime_type: &str) -> bool {
    mime_type == "application/octet-stream"
        && file_name
            .strip_prefix("e2ee-")
            .and_then(|rest| rest.strip_suffix(".wabi"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

/// Admission for an upload bound to a conversation. Where readable text is
/// refused, only the opaque encrypted-upload shape is accepted, so no original
/// file name or plaintext bytes are stored. A damaged registry refuses all.
pub async fn admit_channel_upload<'a>(
    state: &'a AppState,
    channel: &wabidb::domain::Channel,
    user_id: i64,
    file_name: &str,
    mime_type: &str,
) -> Result<Option<tokio::sync::RwLockReadGuard<'a, ()>>> {
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Ok(None);
    }
    let guard = state.retention_policy_lock.read().await;
    match require_server_readable_text(state, &channel.channel_id, user_id, "Plaintext file uploads") {
        Ok(()) => Ok(Some(guard)),
        Err(AppError::Forbidden(reason)) if reason == REGISTRY_UNAVAILABLE => Err(AppError::Forbidden(reason)),
        Err(_) if user_id > 0 && state.bot_registry.is_bot(user_id as u64).await => Err(AppError::Forbidden(
            "AI accounts cannot add files to this conversation: it uses experimental encryption or is waiting for it".into(),
        )),
        Err(_) if is_opaque_encrypted_upload(file_name, mime_type) => Ok(Some(guard)),
        Err(_) => Err(AppError::Forbidden(
            "Plaintext files cannot be attached to this conversation: it uses experimental encryption or is waiting for it. Send the file from an updated Wabi client, which encrypts it first.".into(),
        )),
    }
}

/// Enforce the private-room content boundary before any server-side content
/// processing. Returns true when this room is E2EE and the opaque envelope is
/// valid for the current epoch. Signature verification is intentionally an
/// endpoint responsibility: the server has no private identity key and cannot
/// make itself an end-to-end authenticity authority.
pub async fn validate_outbound_message(
    state: &AppState, channel_id: &str, user_id: i64, content: &str,
) -> std::result::Result<bool, String> {
    // An ordinary room is never encrypted. A room that nobody knows is looked for.
    let room = state.wdb.get_channel(channel_id).await.ok().flatten();
    if room.is_some_and(|room| !crate::channel_access::is_conversation(room.channel_kind)) && !is_ciphertext(content) {
        return Ok(false);
    }
    let mut data = read_room(state, channel_id).map_err(|_| REGISTRY_UNAVAILABLE.to_string())?;
    let room = data.rooms.remove(channel_id).filter(|r| r.enabled);
    let Some(room) = room else {
        if is_ciphertext(content) { return Err("E2EE envelopes are only accepted in an E2EE conversation".into()); }
        if let Some(refusal) = new_room_plaintext_refusal(&data, channel_id, user_id) {
            return Err(refusal.into());
        }
        return Ok(false);
    };
    let envelope = parse_message(content).ok_or_else(|| "This E2EE conversation requires a valid encrypted message envelope".to_string())?;
    if envelope.v != 1 || envelope.room != channel_id || envelope.epoch != room.epoch {
        return Err("Encrypted message belongs to the wrong room or key epoch".into());
    }
    let envelope_revision = envelope.membership_revision.parse::<u64>().map_err(|_| "Invalid encrypted membership revision".to_string())?;
    let current_revision = wabidb::projections::channel_members::ChannelMembersProjection::revision(
        &state.wdb.engine().projection_state(), channel_id,
    ).map_err(|e| format!("Could not verify encrypted membership revision: {e}"))?;
    let member_ids: BTreeSet<i64> = state.wdb.list_channel_members(channel_id).await
        .map_err(|e| format!("Could not verify encrypted recipients: {e}"))?
        .into_iter().filter_map(|m| i64::try_from(m.user_id).ok()).collect();
    let (people, _) = split_ai_accounts(state, &member_ids).await;
    let data = read_data(state, None, &people).map_err(|_| REGISTRY_UNAVAILABLE.to_string())?;
    let expected_devices = device_pairs(active_devices(&data, &people));
    if room.membership_revision != current_revision || envelope_revision != current_revision || envelope_revision != room.membership_revision || envelope.membership_revision != current_revision.to_string() {
        return Err("Conversation membership changed. Rekey this E2EE room before sending more messages.".into());
    }
    if expected_devices != envelope_pairs(&room.envelopes) {
        return Err("E2EE device set changed. Rekey this room before sending more messages.".into());
    }
    // `expected_devices` are those of the people here, so a device of an AI account is none.
    let registered_sender = expected_devices.contains(&(user_id, envelope.sender_device_id.clone()));
    if !registered_sender { return Err("Encrypted message came from an unregistered or revoked device".into()); }
    if envelope.iv.is_empty() || envelope.iv.len() > MAX_KEY_FIELD || envelope.ciphertext.is_empty() || envelope.signature.is_empty() || envelope.signature.len() > MAX_KEY_FIELD {
        return Err("Malformed encrypted message envelope".into());
    }
    // The client's AES-GCM/ECDSA-P256 output: a 12-byte IV, ciphertext with
    // at least its 16-byte tag, a 64-byte signature, all standard base64. A
    // readable value in any of these fields does not decode to that shape.
    let decoded_len = |value: &str| {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.decode(value).ok().map(|bytes| bytes.len())
    };
    if decoded_len(&envelope.iv) != Some(12)
        || decoded_len(&envelope.ciphertext).is_none_or(|len| len < 16)
        || decoded_len(&envelope.signature) != Some(64)
    {
        return Err("Malformed encrypted message envelope".into());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_of_an_older_version_is_read_whole_or_not_at_all() {
        for damaged in ["", "{", "{}", "null", "[]", r#"{"devices":[],"rooms":[]}"#, "private-canary"] {
            let error = (OLD_FILE.read)(damaged.as_bytes()).unwrap_err().to_string();
            assert!(!error.contains("private-canary"), "{error}");
        }
        // Before new rooms waited for encryption there were only these two.
        assert!((OLD_FILE.read)(br#"{"devices":[],"rooms":{}}"#).unwrap().is_empty());
        let device = |id: &str, user: i64, created: &str| json!({
            "deviceId": id, "userId": user, "label": null, "encryptionPublicKey": "k", "signingPublicKey": "k",
            "createdAt": created, "lastSeenAt": created, "revokedAt": null,
        });
        let known = json!({
            "devices": [device("device-one", 7, "2026-09-01"), device("device-two", 8, "2026-09-02"), device("device-three", 7, "2026-09-03")],
            "rooms": {"dm-1": {"channelId": "dm-1", "enabled": true, "epoch": 3, "membershipRevision": 9, "enabledByUserId": 7,
                "enabledAt": "2026-09-15", "rekeyedAt": "2026-09-15", "envelopes": []}},
            "newRoomPolicies": {"dm-2": {"mode": "server_readable", "createdAt": "2026-10-01", "chosenByUserId": 7, "consentingUserIds": [7]}},
            "albumAgreements": {"dm-1": [7, 8]},
        });
        let documents = (OLD_FILE.read)(known.to_string().as_bytes()).unwrap();
        assert_eq!(documents.len(), 5);
        assert_eq!(documents[&(ENCRYPTION_DEVICES, "7".into())].as_array().unwrap().len(), 2);
        assert_eq!(documents[&(NEW_ROOM_MODES, "dm-2".into())], known["newRoomPolicies"]["dm-2"]);
        assert_eq!(documents[&(ENCRYPTED_ROOMS, "dm-1".into())], known["rooms"]["dm-1"]);
        assert_eq!(documents[&(ALBUM_AGREEMENTS, "dm-1".into())], json!([7, 8]));
    }

    async fn make_test_state() -> (tempfile::TempDir, Arc<AppState>) {
        // Keep the TempDir alive for the whole test: dropping it deletes the
        // data dir out from under AppState and the first engine write panics
        // with NotFound. Callers must bind the returned TempDir.
        let data_dir = tempfile::tempdir().unwrap();
        let uploads_dir = data_dir.path().join("uploads");
        std::fs::create_dir_all(&uploads_dir).unwrap();
        let config = crate::config::ServerConfig {
            host: "127.0.0.1".into(),
            port: 3001,
            data_dir: data_dir.path().to_string_lossy().to_string(),
            uploads_dir: uploads_dir.to_string_lossy().to_string(),
            jwt_secret: "test-secret".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test-node".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: data_dir.path().join("blacklist.txt").to_string_lossy().to_string(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: Default::default(),
        };
        (data_dir, Arc::new(AppState::new(config).await.unwrap()))
    }

    #[tokio::test]
    async fn what_cannot_be_read_closes_the_room_and_is_not_written_over() {
        let (_directory, state) = make_test_state().await;
        mark_new_room_pending(&state, "dm-test", 1).await.unwrap();
        state.wdb.engine().change_tables(|tables| tables.insert(server_notes::TABLE, "encrypted_rooms\0dm-test", "{private-canary")).await.unwrap();
        assert_eq!(validate_outbound_message(&state, "dm-test", 1, "hello").await.unwrap_err(), REGISTRY_UNAVAILABLE);
        assert!(room_is_enabled(&state, "dm-test").is_err());
        assert!(mark_new_room_pending(&state, "dm-test", 1).await.is_err());
        let kept = state.wdb.engine().projection_state().get(server_notes::TABLE, b"encrypted_rooms\0dm-test").unwrap();
        assert_eq!(kept.unwrap(), b"{private-canary");
        // Another private room does not suffer from it, and an ordinary one is not looked up.
        mark_new_room_pending(&state, "dm-other", 1).await.unwrap();
        let room = state.wdb.create_channel("ordinary", wabidb::domain::ChannelKind::Text, 1, false).await.unwrap();
        assert_eq!(validate_outbound_message(&state, &room, 1, "hello").await, Ok(false));
        assert!(validate_outbound_message(&state, &room, 1, "wabi-e2ee-v1:{}").await.is_err());
    }

    /// Nobody can say yet what these rooms are, so every private room is closed.
    #[tokio::test]
    async fn before_the_old_file_is_taken_over_no_private_room_takes_text() {
        let (_directory, state) = make_test_state().await;
        state.wdb.engine().change_tables(|tables| tables.clear_table(server_notes::TABLE)).await.unwrap();
        assert_eq!(validate_outbound_message(&state, "dm-test", 1, "hello").await.unwrap_err(), REGISTRY_UNAVAILABLE);
        assert!(mark_new_room_readable(&state, "dm-test", 1).await.is_err());
        assert!(room_was_known(&state, "dm-test").is_err());
    }

    #[tokio::test]
    async fn new_room_requires_each_sender_to_choose_plaintext_and_recreation_resets_it() {
        let (_directory, state) = make_test_state().await;
        mark_new_room_pending(&state, "dm-test", 1).await.unwrap();
        assert!(validate_outbound_message(&state, "dm-test", 1, "private-canary").await.is_err());
        assert!(validate_outbound_message(&state, "dm-test", 2, "private-canary").await.is_err());

        change_room(&state, "test", 1, "dm-test", |data| {
            let policy = data.new_room_policies.get_mut("dm-test").unwrap();
            policy.mode = NewRoomMode::ServerReadable;
            policy.chosen_by_user_id = Some(1);
            policy.consenting_user_ids.insert(1);
            Ok(())
        }).await.unwrap();
        assert!(!validate_outbound_message(&state, "dm-test", 1, "private-canary").await.unwrap());
        assert!(validate_outbound_message(&state, "dm-test", 2, "private-canary").await
            .unwrap_err().contains("your own device"));

        // Stable DM IDs can be reused after deletion. The new conversation
        // must not inherit the previous conversation's plaintext choice.
        mark_new_room_pending(&state, "dm-test", 1).await.unwrap();
        assert!(validate_outbound_message(&state, "dm-test", 1, "private-canary").await.is_err());
        assert_eq!(read_room(&state, "dm-test").unwrap().new_room_policies["dm-test"].mode, NewRoomMode::PendingEncryption);
    }

    #[tokio::test]
    async fn the_chat_with_an_ai_never_changes_a_mode_that_is_there() {
        let (_directory, state) = make_test_state().await;
        let mode_of = |id: &str| read_room(&state, id).unwrap().new_room_policies[id].clone();
        mark_new_room_pending(&state, "dm-pending", 2).await.unwrap();
        assert!(!mark_new_room_readable(&state, "dm-pending", 2).await.unwrap());
        assert_eq!(mode_of("dm-pending").mode, NewRoomMode::PendingEncryption);
        assert!(mark_new_room_readable(&state, "dm-new", 2).await.unwrap());
        let policy = mode_of("dm-new");
        assert_eq!((policy.mode, policy.consenting_user_ids), (NewRoomMode::ServerReadable, BTreeSet::from([2])));
        assert!(!mark_new_room_readable(&state, "dm-new", 3).await.unwrap());
        assert_eq!(mode_of("dm-new").consenting_user_ids, BTreeSet::from([2]));
        forget_new_room(&state, "dm-new").await.unwrap();
        assert!(!room_was_known(&state, "dm-new").unwrap());
    }
}
