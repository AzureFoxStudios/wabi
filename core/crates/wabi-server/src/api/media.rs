//! Media room HTTP API and Authority-side media broker.
//!
//! The Authority owns membership/policy and room placement. Shared Media Nodes
//! own backend root credentials and packet infrastructure. LiveKit join tokens
//! are therefore minted on the assigned Media Node through the authenticated
//! outbound job channel, never from a root SFU secret copied into the Authority.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

use crate::api::auth::handle_turn_credentials;
use crate::auth_extractor::{AuthUser, OptionalAuthUser};
use crate::jobs::JobStatus;
use crate::media::{MediaRoom, MediaRoomError, MediaRoomStatus};
use crate::nodes::{NodeCapability, NodeStatus};
use crate::state::AppState;

const NODE_SECRET_HEADER: &str = "x-wabi-node-secret";
const MEDIA_TOKEN_WAIT: Duration = Duration::from_secs(15);
const MEDIA_TOKEN_POLL: Duration = Duration::from_millis(75);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomRequest {
    pub channel_id: String,
    #[serde(default = "default_max_participants")]
    pub max_participants: u32,
}

/// As for a stored call (`api/calls.rs`).
const MAX_ROOM_PARTICIPANTS: u32 = 1000;

fn default_max_participants() -> u32 {
    50
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomResponse {
    pub room: MediaRoom,
    /// True when this holds in memory only, because the list of rooms could not
    /// be saved. A call goes on all the same.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[serde(rename = "notSaved")]
    not_saved: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointResponse {
    pub room_id: String,
    pub endpoint: Option<String>,
    pub fallback_to_primary: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignRoomRequest {
    pub node_id: String,
    pub sfu_endpoint: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkActiveRequest {
    pub node_id: String,
    pub sfu_endpoint: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivekitTokenRequest {
    pub channel_id: String,
    #[serde(default)]
    pub socket_id: String,
    /// Ignored: the token's name is always the caller's own account name.
    /// Kept so that older clients that still send it deserialize.
    #[serde(default)]
    pub display_name: Option<String>,
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/rooms", post(create_room))
        .route("/rooms", get(list_rooms))
        .route("/rooms/{room_id}", get(get_room))
        .route("/rooms/by-channel/{channel_id}", get(find_by_channel))
        .route("/rooms/{room_id}/assign", post(assign_room))
        .route("/rooms/{room_id}/active", post(mark_active))
        .route("/rooms/{room_id}/close", post(close_room))
        .route("/rooms/{room_id}/endpoint", get(get_endpoint))
        .route("/livekit/token", post(create_livekit_token))
        .route("/turn-credentials", get(handle_turn_credentials))
        .route("/runtime", get(media_runtime_snapshot))
        .with_state(state)
}

/// Keep channel/role admission and the original credential valid until a
/// room operation finishes, even if the caller disconnects after dispatch.
struct MediaAdmission {
    _membership: tokio::sync::OwnedRwLockReadGuard<()>,
    _credential: crate::auth_extractor::CurrentAuthorizationGuard,
}

async fn admit_media(state: &AppState, auth: &AuthUser) -> Result<MediaAdmission, MediaApiError> {
    // Owner answer 8: helper machines and their addresses are not shown to
    // bots. Every room reply carries the assigned helper and its endpoint,
    // and a bot gets no relay password or LiveKit token to use them with.
    if auth.is_bot {
        return Err(MediaApiError::Forbidden);
    }
    let membership = state.membership_gate.clone().read_owned().await;
    let credential = auth
        .admit_current(state)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    Ok(MediaAdmission {
        _membership: membership,
        _credential: credential,
    })
}

impl MediaAdmission {
    async fn run<T, Fut>(self, state: &AppState, operation: Fut) -> Result<T, MediaApiError>
    where
        T: Send + 'static,
        Fut: std::future::Future<Output = Result<T, MediaApiError>> + Send + 'static,
    {
        state
            .instance_operations
            .spawn(async move {
                let _authorization = self;
                operation.await
            })
            .await
            .map_err(|_| MediaApiError::Internal)?
    }
}

async fn create_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<CreateRoomRequest>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let authorization = admit_media(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            // Media room creation is not a discovery endpoint. Prove current channel
            // access before allocating shared-node resources.
            let channel = crate::channel_access::require_access(&state, auth.user_id, &req.channel_id)
                .await
                .map_err(|_| MediaApiError::Forbidden)?;
            // Only rooms where people call each other, and nobody in a timeout.
            if channel.channel_kind != ChannelKind::Voice
                && !crate::channel_access::is_conversation(channel.channel_kind)
            {
                return Err(MediaApiError::Forbidden);
            }
            refuse_timed_out(&state, &req.channel_id, auth.user_id).await?;
            let limit = req.max_participants.min(MAX_ROOM_PARTICIPANTS);
            let room = ensure_media_room(&state, req.channel_id, limit).await?;
            Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
        })
        .await
}

async fn ensure_media_room(
    state: &Arc<AppState>,
    channel_id: String,
    max_participants: u32,
) -> Result<MediaRoom, MediaApiError> {
    let mut room = state
        .media_registry
        .create_room(channel_id, max_participants.max(1))
        .await
        .map_err(MediaApiError::from)?;
    // A helper revoked while a room was being given to it, or before rooms were
    // given back at all.
    if let Some(node_id) = room.assigned_node_id.clone() {
        let nodes = state.node_registry.list_nodes().await;
        if nodes.iter().any(|node| node.node_id == node_id && node.status == NodeStatus::Revoked) {
            state.media_registry.release_node(&node_id).await;
            room = state.media_registry.get_room(&room.room_id).await.ok_or(MediaApiError::NotFound)?;
        }
    }

    let mut assigned_now = false;
    if room.status == MediaRoomStatus::Pending {
        let nodes = state.node_registry.list_nodes().await;
        let catalog = &state.media_nodes;
        let preferred_region = preferred_media_region();
        let advertisements = catalog.list().await;
        let selected = catalog
            .select(&nodes, room.max_participants, preferred_region.as_deref())
            .await;

        let assignment = if let Some(selected) = selected {
            tracing::info!(
                "[media] selected advertised node={} provider={} region={:?} shared={:?}",
                selected.node_id,
                selected.provider,
                selected.region,
                selected.sharing
            );
            Some((selected.node_id, Some(selected.endpoint)))
        } else {
            nodes
                .iter()
                .find(|node| {
                    node.status == NodeStatus::Online
                        && node.capabilities.contains(&NodeCapability::MediaRelay)
                        && !advertisements
                            .iter()
                            .any(|record| record.node_id == node.node_id)
                })
                .map(|node| {
                    let endpoint = node
                        .lan_reachable_at
                        .as_ref()
                        .or(node.endpoint.as_ref())
                        .cloned();
                    (node.node_id.clone(), endpoint)
                })
        };

        if let Some((node_id, endpoint)) = assignment {
            room = state
                .media_registry
                .assign_room(&room.room_id, &node_id, endpoint)
                .await
                .map_err(MediaApiError::from)?;
            assigned_now = true;
            tracing::info!(
                "[media] auto-assigned tenant={} room={} to node {}",
                room.tenant_namespace,
                room.room_id,
                node_id
            );
        }
    }

    if assigned_now {
        submit_media_operation(state, &room, "activate_room", serde_json::json!({})).await?;
    }
    Ok(room)
}

async fn submit_media_operation(
    state: &Arc<AppState>,
    room: &MediaRoom,
    operation: &str,
    extra: serde_json::Value,
) -> Result<crate::jobs::Job, MediaApiError> {
    let assigned_node_id = room
        .assigned_node_id
        .clone()
        .ok_or(MediaApiError::Unavailable)?;
    let mut payload = serde_json::json!({
        "operation": operation,
        "tenantNamespace": room.tenant_namespace.clone(),
        "roomId": room.room_id.clone(),
        "externalRoomName": room.external_room_name.clone(),
        "channelId": room.channel_id.clone(),
        "assignedNodeId": assigned_node_id,
        "maxParticipants": room.max_participants,
    });
    if let (Some(target), Some(source)) = (payload.as_object_mut(), extra.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    Ok(state
        .job_queue
        .submit(crate::jobs::SubmitJobRequest {
            kind: crate::jobs::JobKind::MediaRelay,
            payload,
            max_retries: 2,
        })
        .await)
}

/// A DM or group call is private: to anyone outside the chat, the owner
/// included, its room answers like an unknown id. Server rank is not consulted.
/// So does a human space's room to an AI account outside it.
async fn refuse_private_room_outsider(
    state: &AppState,
    user_id: i64,
    channel_id: &str,
) -> Result<(), MediaApiError> {
    match crate::channel_access::room_hidden_from(state, user_id, channel_id).await {
        Ok(false) => Ok(()),
        Ok(true) => Err(MediaApiError::NotFound),
        Err(error) => {
            tracing::error!("media room read check failed: {error}");
            Err(MediaApiError::RoomCheckUnavailable)
        }
    }
}

async fn get_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(room_id): Path<String>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let _authorization = admit_media(&state, &auth).await?;
    let room = state
        .media_registry
        .get_room(&room_id)
        .await
        .ok_or(MediaApiError::NotFound)?;
    refuse_private_room_outsider(&state, auth.user_id, &room.channel_id).await?;
    crate::channel_access::require_access(&state, auth.user_id, &room.channel_id)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
}

async fn find_by_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let _authorization = admit_media(&state, &auth).await?;
    crate::channel_access::require_access(&state, auth.user_id, &channel_id)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    let room = state
        .media_registry
        .find_by_channel(&channel_id)
        .await
        .ok_or(MediaApiError::NotFound)?;
    Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
}

async fn assign_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(room_id): Path<String>,
    Json(req): Json<AssignRoomRequest>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let authorization = admit_media(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            if auth.is_guest || auth.is_bot || !state.is_admin(auth.user_id).await {
                return Err(MediaApiError::Forbidden);
            }
            // Placing a Pending room is hosting work; repointing a room that
            // is already Assigned or Active moves a live call, which may hold
            // accounts of equal or higher rank: owner only, like close.
            let allow_reassign = state.is_owner(auth.user_id).await;
            let current = state
                .media_registry
                .get_room(&room_id)
                .await
                .ok_or(MediaApiError::NotFound)?;
            // A DM or group call is private: to anyone outside the chat, the
            // owner included, its room answers like an unknown id.
            match crate::channel_access::private_chat_hidden_from(
                &state,
                auth.user_id,
                &current.channel_id,
            )
            .await
            {
                Ok(false) => {}
                Ok(true) => return Err(MediaApiError::NotFound),
                Err(error) => {
                    tracing::error!("media room assign check failed: {error}");
                    return Err(MediaApiError::RoomCheckUnavailable);
                }
            }
            if !allow_reassign
                && matches!(
                    current.status,
                    MediaRoomStatus::Assigned | MediaRoomStatus::Active
                )
            {
                return Err(MediaRoomError::AlreadyPlaced.into());
            }
            let nodes = state.node_registry.list_nodes().await;
            let Some(node) = nodes.iter().find(|node| {
                node.node_id == req.node_id
                    && node.status != NodeStatus::Revoked
                    && node.capabilities.contains(&NodeCapability::MediaRelay)
            }) else {
                return Err(MediaRoomError::InvalidNode.into());
            };
            if let Some(address) = &req.sfu_endpoint {
                if !is_address_of(&state, node, address).await {
                    return Err(MediaApiError::UnknownAddress);
                }
            }
            let room = state
                .media_registry
                .place_room(&room_id, &req.node_id, req.sfu_endpoint, allow_reassign)
                .await
                .map_err(MediaApiError::from)?;
            submit_media_operation(&state, &room, "activate_room", serde_json::json!({})).await?;
            Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
        })
        .await
}

/// Whether the helper machine itself said that it can be reached there. Everybody
/// in the room is given the address as the place of the call, so nobody types one.
async fn is_address_of(state: &AppState, node: &crate::nodes::HelperNode, address: &str) -> bool {
    let plain = |address: &str| address.trim().trim_end_matches('/').to_owned();
    let advertised = state.media_nodes.get(&node.node_id).await.and_then(|record| record.advertisement.sfu_endpoint);
    let known = [advertised, node.endpoint.clone(), node.lan_reachable_at.clone()];
    let address = plain(address);
    known.iter().flatten().any(|known| plain(known) == address)
}

async fn mark_active(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<String>,
    Json(req): Json<MarkActiveRequest>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let node_secret = headers
        .get(NODE_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or(MediaApiError::Forbidden)?;
    let node = state
        .node_registry
        .authenticate_node(&req.node_id, node_secret)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    if !node.capabilities.contains(&NodeCapability::MediaRelay) {
        return Err(MediaApiError::Forbidden);
    }

    let room = state
        .media_registry
        .mark_active(&room_id, &req.node_id, req.sfu_endpoint)
        .await
        .map_err(MediaApiError::from)?;
    Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
}

async fn close_room(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(room_id): Path<String>,
) -> Result<Json<RoomResponse>, MediaApiError> {
    let authorization = admit_media(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            let existing = state
                .media_registry
                .get_room(&room_id)
                .await
                .ok_or(MediaApiError::NotFound)?;
            fn unavailable(error: impl std::fmt::Display) -> MediaApiError {
                tracing::error!("media room close check failed: {error}");
                MediaApiError::RoomCheckUnavailable
            }
            let channel_id = existing.channel_id.as_str();
            let channel = state.wdb.get_channel(channel_id).await.map_err(unavailable)?;
            let private = match &channel {
                Some(channel) => crate::channel_access::is_conversation(channel.channel_kind),
                None => channel_id.starts_with("dm-") || channel_id.starts_with("group-"),
            };
            if private {
                // A DM or group call is closed from inside the chat only:
                // either person in a DM, the group's owner in a group.
                // Server rank is never consulted here.
                let Some(channel) = channel else {
                    return Err(MediaApiError::NotFound);
                };
                if !crate::channel_access::is_member(&state, auth.user_id, channel_id)
                    .await
                    .map_err(unavailable)?
                {
                    return Err(MediaApiError::NotFound);
                }
                if auth.is_guest || auth.is_bot {
                    return Err(MediaApiError::Forbidden);
                }
                if channel.channel_kind == ChannelKind::GroupDm {
                    let members = state
                        .wdb
                        .list_channel_members(channel_id)
                        .await
                        .map_err(unavailable)?;
                    if crate::channel_access::group_owner(&channel, &members)
                        != Some(auth.user_id as u64)
                    {
                        return Err(MediaApiError::Forbidden);
                    }
                }
            } else {
                if auth.is_guest || auth.is_bot || !state.is_admin(auth.user_id).await {
                    return Err(MediaApiError::Forbidden);
                }
                // A media room carries no participant list, so a close by server
                // rank may reach accounts of equal or higher rank: owner only.
                if !state.is_owner(auth.user_id).await {
                    return Err(MediaApiError::Forbidden);
                }
            }
            let room = state
                .media_registry
                .close_room(&room_id)
                .await
                .map_err(MediaApiError::from)?;
            Ok(Json(RoomResponse { not_saved: state.media_registry.is_unsaved(), room }))
        })
        .await
}

async fn list_rooms(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<Vec<MediaRoom>>, MediaApiError> {
    let _authorization = admit_media(&state, &auth).await?;
    if auth.is_guest || auth.is_bot || !state.is_admin(auth.user_id).await {
        return Err(MediaApiError::Forbidden);
    }
    // A DM or group call is private: only its members see its room, whatever
    // their server rank. An unreadable check refuses the whole list.
    let mut visible = Vec::new();
    for room in state.media_registry.list_rooms().await {
        match crate::channel_access::private_chat_hidden_from(&state, auth.user_id, &room.channel_id)
            .await
        {
            Ok(false) => visible.push(room),
            Ok(true) => {}
            Err(error) => {
                tracing::error!("media room list check failed: {error}");
                return Err(MediaApiError::RoomCheckUnavailable);
            }
        }
    }
    Ok(Json(visible))
}

async fn get_endpoint(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(room_id): Path<String>,
) -> Result<Json<EndpointResponse>, MediaApiError> {
    let _authorization = admit_media(&state, &auth).await?;
    let room = state
        .media_registry
        .get_room(&room_id)
        .await
        .ok_or(MediaApiError::NotFound)?;
    refuse_private_room_outsider(&state, auth.user_id, &room.channel_id).await?;
    crate::channel_access::require_access(&state, auth.user_id, &room.channel_id)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    let endpoint = state.media_registry.active_endpoint(&room_id).await;
    let fallback_to_primary = endpoint.is_none();
    Ok(Json(EndpointResponse {
        room_id,
        endpoint,
        fallback_to_primary,
    }))
}

/// A timed-out person gets no way into a call of a voice room, not even to listen.
async fn refuse_timed_out(state: &AppState, channel_id: &str, user_id: i64) -> Result<(), MediaApiError> {
    match crate::channel_access::active_timeout(state, channel_id, user_id).await {
        Ok(None) => Ok(()),
        Ok(Some(_)) => Err(MediaApiError::Forbidden),
        Err(_) => Err(MediaApiError::Internal),
    }
}

async fn create_livekit_token(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<LivekitTokenRequest>,
) -> Result<Json<serde_json::Value>, MediaApiError> {
    if !cfg!(feature = "experimental-livekit-broker") {
        return Err(MediaApiError::Unavailable);
    }
    if auth.user_id <= 0 || auth.is_bot || req.socket_id.trim().is_empty() {
        return Err(MediaApiError::Forbidden);
    }
    // Body extraction may have waited behind a slow sender. Admission is based
    // on current credentials and room policy at the time we dispatch the job.
    let admission = state.membership_gate.read().await;
    let credential = auth
        .admit_current(&state)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    let channel_gate = crate::channel_access::publication_gate(&state, &req.channel_id)
        .lock()
        .await;
    let channel = crate::channel_access::require_access(&state, auth.user_id, &req.channel_id)
        .await
        .map_err(|_| MediaApiError::Forbidden)?;
    if channel.channel_kind != ChannelKind::Voice {
        return Err(MediaApiError::Forbidden);
    }
    // Under the gate, as in voice-channel-join.
    refuse_timed_out(&state, &req.channel_id, auth.user_id).await?;

    // Bind HTTP media credentials to the exact live Socket.IO device that won
    // voice admission. An account's speaker tab cannot lend its permission to
    // another tab/device by merely sharing the account access token.
    let device = state
        .socket_io()
        .and_then(|io| io.sockets().into_iter().find(|socket| socket.id.to_string() == req.socket_id))
        .and_then(|socket| socket.extensions.get::<crate::socketio::SioIdentity>().map(|identity| identity.clone()))
        .filter(|identity| identity.user_id == auth.user_id)
        .ok_or(MediaApiError::Forbidden)?;
    // The identity names the socket's sign-in. A token asked for by another
    // sign-in of the same account would stay in the call when that one is signed
    // out. Tokens older than sign-in ids name none and are compared with nothing.
    let asking = crate::state::RevocationStore::sign_in_of(&auth.jti);
    if device.sign_in.as_deref().zip(asking).is_some_and(|(socket, asking)| socket != asking) {
        return Err(MediaApiError::Forbidden);
    }
    let voice_admission = crate::api::voice_policy::admission_for(
        &state.config.data_dir,
        &req.channel_id,
        auth.user_id,
        &req.socket_id,
    )
    .ok_or(MediaApiError::Forbidden)?;
    // Taken while the credential and the channel gate are held, so it is clearly
    // before or after any sign-out or kick. The Media Node takes a device with a
    // later admission for one Wabi let back in.
    let admitted_at_ms = chrono::Utc::now().timestamp_millis();

    let room =
        ensure_media_room(&state, req.channel_id.clone(), default_max_participants()).await?;
    let node_id = room
        .assigned_node_id
        .clone()
        .ok_or(MediaApiError::Unavailable)?;

    let advertisement = state.media_nodes
        .get(&node_id)
        .await
        .ok_or(MediaApiError::Unavailable)?;
    if advertisement.advertisement.provider != "livekit"
        || !advertisement.advertisement.accepting_new_rooms
    {
        return Err(MediaApiError::Unavailable);
    }

    // Moderation can change after admission, so re-read durable state while
    // minting every short-lived grant instead of trusting the admission copy.
    let server_muted = state
        .wdb
        .is_user_muted(&req.channel_id, auth.user_id as u64)
        .await
        .map_err(|_| MediaApiError::Internal)?;
    let server_deafened = state
        .wdb
        .is_user_deafened(&req.channel_id, auth.user_id as u64)
        .await
        .map_err(|_| MediaApiError::Internal)?;
    let can_publish = !server_muted && !voice_admission.listening_only;
    let can_publish_microphone = can_publish;
    let can_subscribe = !server_deafened;
    let publish_sources = if !can_publish {
        serde_json::json!([])
    } else {
        serde_json::json!(["microphone", "camera", "screen_share", "screen_share_audio"])
    };
    // Other callers see this name on the participant's tiles, so it is always
    // the caller's own account name; `req.display_name` is ignored.
    let display_name = auth.username.chars().take(128).collect::<String>();
    let identity = crate::api::media_permissions::livekit_device_identity(
        auth.user_id,
        device.sign_in.as_deref(),
        &req.socket_id,
    );
    let stable_user_id = format!("user-{}", auth.user_id);

    let job = submit_media_operation(
        &state,
        &room,
        "mint_token",
        serde_json::json!({
            "identity": identity.clone(),
            "displayName": display_name,
            "ttlSeconds": 60,
            "admittedAtMs": admitted_at_ms,
            "grants": {
                "canPublish": can_publish,
                "canSubscribe": can_subscribe,
                "canPublishData": true,
                "canPublishSources": publish_sources,
            }
        }),
    )
    .await?;
    drop(credential);
    drop(channel_gate);
    drop(admission);

    let deadline = Instant::now() + MEDIA_TOKEN_WAIT;
    loop {
        let current = state
            .job_queue
            .list_jobs(None)
            .await
            .into_iter()
            .find(|candidate| candidate.job_id == job.job_id)
            .ok_or(MediaApiError::Internal)?;
        match current.status {
            JobStatus::Completed => {
                let mut result = current.result_payload.ok_or(MediaApiError::Internal)?;
                validate_livekit_token_result(&result, &room, &identity)?;
                // A helper can respond long after a kick, password reset, or
                // moderation change. Do not return a previously minted grant
                // to a caller who no longer qualifies for it.
                let _admission = state.membership_gate.read().await;
                let _credential = auth
                    .admit_current(&state)
                    .await
                    .map_err(|_| MediaApiError::Forbidden)?;
                let _channel = crate::channel_access::publication_gate(&state, &req.channel_id)
                    .lock()
                    .await;
                crate::channel_access::require_access(&state, auth.user_id, &req.channel_id)
                    .await
                    .map_err(|_| MediaApiError::Forbidden)?;
                let muted = state
                    .wdb
                    .is_user_muted(&req.channel_id, auth.user_id as u64)
                    .await
                    .map_err(|_| MediaApiError::Internal)?;
                let deafened = state
                    .wdb
                    .is_user_deafened(&req.channel_id, auth.user_id as u64)
                    .await
                    .map_err(|_| MediaApiError::Internal)?;
                let current_admission = crate::api::voice_policy::admission_for(
                    &state.config.data_dir,
                    &req.channel_id,
                    auth.user_id,
                    &req.socket_id,
                )
                .ok_or(MediaApiError::Forbidden)?;
                if current_admission != voice_admission {
                    return Err(MediaApiError::Forbidden);
                }
                refuse_timed_out(&state, &req.channel_id, auth.user_id).await?;
                if (can_publish && muted) || (can_subscribe && deafened) {
                    return Err(MediaApiError::Forbidden);
                }
                let object = result.as_object_mut().ok_or(MediaApiError::Internal)?;
                object.insert("stableUserId".into(), serde_json::json!(stable_user_id));
                object.insert("canPublish".into(), serde_json::json!(can_publish));
                object.insert(
                    "canPublishMicrophone".into(),
                    serde_json::json!(can_publish_microphone),
                );
                object.insert("canSubscribe".into(), serde_json::json!(can_subscribe));
                object.insert(
                    "listeningOnly".into(),
                    serde_json::json!(voice_admission.listening_only),
                );
                object.insert(
                    "mutedOnEntry".into(),
                    serde_json::json!(voice_admission.muted_on_entry),
                );
                object.insert("serverMuted".into(), serde_json::json!(server_muted));
                object.insert("serverDeafened".into(), serde_json::json!(server_deafened));
                // While the guards above are held: a sign-out or a kick is either
                // before this check or finds the device in the list.
                crate::api::livekit_removal::remember_device(&state.config.data_dir, &identity, &room);
                return Ok(Json(result));
            }
            JobStatus::DeadLettered | JobStatus::Failed | JobStatus::Cancelled => {
                tracing::warn!(
                    job_id = current.job_id,
                    error = ?current.error_message,
                    "media token job failed"
                );
                return Err(MediaApiError::Unavailable);
            }
            JobStatus::Pending | JobStatus::Running => {}
        }
        if Instant::now() >= deadline {
            return Err(MediaApiError::Unavailable);
        }
        tokio::time::sleep(MEDIA_TOKEN_POLL).await;
    }
}

fn validate_livekit_token_result(
    result: &serde_json::Value,
    room: &MediaRoom,
    identity: &str,
) -> Result<(), MediaApiError> {
    let object = result.as_object().ok_or(MediaApiError::Internal)?;
    let has_token = object
        .get("token")
        .and_then(|value| value.as_str())
        .is_some_and(|value| !value.is_empty());
    let url_ok = object
        .get("url")
        .and_then(|value| value.as_str())
        .is_some_and(|value| {
            value.starts_with("wss://")
                || value.starts_with("ws://")
                || value.starts_with("https://")
                || value.starts_with("http://")
        });
    let room_ok = object.get("roomName").and_then(|value| value.as_str())
        == Some(room.external_room_name.as_str());
    let identity_ok = object.get("identity").and_then(|value| value.as_str()) == Some(identity);
    if has_token && url_ok && room_ok && identity_ok {
        Ok(())
    } else {
        Err(MediaApiError::Internal)
    }
}

fn preferred_media_region() -> Option<String> {
    std::env::var("WABI_MEDIA_PREFERRED_REGION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimePayload {
    media: Option<ServerMediaRuntimeMediaPayload>,
    notes: Option<ServerMediaRuntimeNotesPayload>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeMediaPayload {
    local_enhanced_enabled: bool,
    srt_gateway_enabled: bool,
    srt_gateway_url: Option<String>,
    opus: Option<ServerMediaRuntimeOpusPayload>,
    turn: Option<ServerMediaRuntimeTurnPayload>,
    gateway: Option<ServerMediaRuntimeGatewayPayload>,
    livekit: Option<ServerMediaRuntimeLivekitPayload>,
    sfu: Option<ServerMediaRuntimeSfuPayload>,
    booster_relay: Option<ServerMediaRuntimeBoosterRelayPayload>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeOpusPayload {
    audio_bitrate_web: u32,
    audio_bitrate_local: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeTurnPayload {
    configured: bool,
    server: Option<String>,
    port: Option<u16>,
    use_turns: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeGatewayPayload {
    configured: bool,
    healthy: bool,
    media_plane_ready: bool,
    last_seen_at: Option<i64>,
    active_streams: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeLivekitPayload {
    configured: bool,
    url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeSfuPayload {
    provider: Option<&'static str>,
    enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeBoosterRelayPayload {
    requested_mode: &'static str,
    effective_mode: &'static str,
    self_hosted: bool,
    self_advertisement: Option<ServerMediaRuntimeBoosterRelaySelfAdvertisementPayload>,
    components: Option<ServerMediaRuntimeBoosterRelayComponentsPayload>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeBoosterRelaySelfAdvertisementPayload {
    status: Option<&'static str>,
    reason: Option<String>,
    updated_at: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeBoosterRelayComponentsPayload {
    turn_configured: bool,
    sfu_configured: bool,
    gateway_configured: bool,
    gateway_healthy: bool,
    gateway_media_plane_ready: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerMediaRuntimeNotesPayload {
    srt_direct_browser_supported: bool,
    message: Option<String>,
}

async fn media_runtime_snapshot(
    State(state): State<Arc<AppState>>,
    OptionalAuthUser(caller): OptionalAuthUser,
) -> Json<ServerMediaRuntimePayload> {
    // The capability snapshot is public, but two fields name machines: the
    // LiveKit URL names a helper machine (owner answer 8) and the call relay's
    // host and port name the relay (owner answer 14). Only a signed-in,
    // currently admitted caller who is not a bot gets either; everyone else
    // still learns whether each is set up. Guests keep both, since they need
    // them to join a voice channel (choice 8).
    let may_see_helper = match caller.as_ref() {
        Some(auth) if !auth.is_bot => auth.admit_current(&state).await.is_ok(),
        _ => false,
    };
    let config = &state.config;
    let turn_endpoint = config.turn_endpoint().ok().flatten();
    let turn_configured = turn_endpoint.is_some();

    let nodes = state.node_registry.list_nodes().await;
    let preferred_region = preferred_media_region();
    let selected = state.media_nodes
        .select(&nodes, 1, preferred_region.as_deref())
        .await
        .filter(|selection| selection.provider == "livekit");
    let configured_url = selected
        .as_ref()
        .map(|selection| selection.endpoint.clone())
        .or_else(|| {
            std::env::var("LIVEKIT_URL")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    let local_binary = tokio::process::Command::new("livekit-server")
        .arg("--version")
        .output()
        .await
        .ok()
        .is_some_and(|output| output.status.success());
    let livekit_configured = configured_url.is_some() || local_binary;
    let livekit_ready = configured_url.is_some() && cfg!(feature = "experimental-livekit-broker");

    Json(ServerMediaRuntimePayload {
        media: Some(ServerMediaRuntimeMediaPayload {
            local_enhanced_enabled: true,
            srt_gateway_enabled: false,
            srt_gateway_url: None,
            opus: Some(ServerMediaRuntimeOpusPayload {
                audio_bitrate_web: 96000,
                audio_bitrate_local: 96000,
            }),
            turn: Some(ServerMediaRuntimeTurnPayload {
                configured: turn_configured,
                server: turn_endpoint
                    .as_ref()
                    .filter(|_| may_see_helper)
                    .map(|endpoint| endpoint.server.clone()),
                port: turn_endpoint
                    .as_ref()
                    .filter(|_| may_see_helper)
                    .map(|endpoint| endpoint.port),
                use_turns: turn_endpoint
                    .as_ref()
                    .is_some_and(|endpoint| endpoint.use_turns),
            }),
            gateway: Some(ServerMediaRuntimeGatewayPayload {
                configured: false,
                healthy: false,
                media_plane_ready: false,
                last_seen_at: None,
                active_streams: 0,
            }),
            livekit: Some(ServerMediaRuntimeLivekitPayload {
                configured: livekit_configured,
                url: configured_url.filter(|_| may_see_helper),
            }),
            sfu: Some(ServerMediaRuntimeSfuPayload {
                provider: livekit_ready.then_some("livekit"),
                enabled: livekit_ready,
            }),
            booster_relay: Some(ServerMediaRuntimeBoosterRelayPayload {
                requested_mode: "off",
                effective_mode: "off",
                self_hosted: true,
                self_advertisement: None,
                components: Some(ServerMediaRuntimeBoosterRelayComponentsPayload {
                    turn_configured,
                    sfu_configured: livekit_configured,
                    gateway_configured: false,
                    gateway_healthy: false,
                    gateway_media_plane_ready: false,
                }),
            }),
        }),
        notes: Some(ServerMediaRuntimeNotesPayload {
            srt_direct_browser_supported: false,
            message: None,
        }),
    })
}

#[derive(Debug)]
pub enum MediaApiError {
    Registry(MediaRoomError),
    NotFound,
    Forbidden,
    Unavailable,
    RoomCheckUnavailable,
    Internal,
    /// The helper machine never named this address as its own.
    UnknownAddress,
}

impl From<MediaRoomError> for MediaApiError {
    fn from(e: MediaRoomError) -> Self {
        MediaApiError::Registry(e)
    }
}

impl IntoResponse for MediaApiError {
    fn into_response(self) -> axum::response::Response {
        let (status, body) = match self {
            MediaApiError::Registry(MediaRoomError::NotFound) | MediaApiError::NotFound => {
                (StatusCode::NOT_FOUND, "room not found")
            }
            MediaApiError::Registry(MediaRoomError::AlreadyExists) => {
                (StatusCode::CONFLICT, "room already exists")
            }
            MediaApiError::Registry(MediaRoomError::InvalidState) => (
                StatusCode::CONFLICT,
                "room is not in a state that allows this action",
            ),
            MediaApiError::Registry(MediaRoomError::InvalidNode) => {
                (StatusCode::BAD_REQUEST, "invalid node for room")
            }
            MediaApiError::Registry(MediaRoomError::AlreadyPlaced) => (
                StatusCode::FORBIDDEN,
                "only the owner can repoint a placed media room",
            ),
            MediaApiError::Registry(MediaRoomError::Io(msg)) => {
                tracing::error!("media room io error: {}", msg);
                (StatusCode::INTERNAL_SERVER_ERROR, "registry io error")
            }
            MediaApiError::Forbidden => (StatusCode::FORBIDDEN, "not authorized for media action"),
            MediaApiError::UnknownAddress => (
                StatusCode::BAD_REQUEST,
                "sfuEndpoint is not an address this helper machine reported; leave it out or use that one",
            ),
            MediaApiError::Unavailable => {
                (StatusCode::SERVICE_UNAVAILABLE, "media node unavailable")
            }
            MediaApiError::RoomCheckUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "media rooms could not be checked",
            ),
            MediaApiError::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "invalid media-node response",
            ),
        };
        (status, body).into_response()
    }
}
