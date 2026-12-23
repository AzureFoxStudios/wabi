//! Runtime participant-permission refresh for an already connected media room.
//!
//! Voice moderation owns policy; media backends own packet enforcement. This
//! module bridges the two through the existing targeted MediaRelay job queue so
//! moderation code never needs LiveKit root credentials. Queueing an update
//! is not confirmation that a helper applied it or that an old token expired.

use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::Arc,
};

use sha2::{Digest, Sha256};
use wabidb::engine::wabi_store::WabiStore;

use crate::{
    api::media_node_catalog,
    jobs::{JobKind, SubmitJobRequest},
    state::AppState,
};

/// Names one sign-in inside a LiveKit identity without giving away its id: a
/// one-way hash, 16 hex characters as the Media Node expects. "none" for a token
/// older than sign-in ids; the node takes that for no tag.
pub fn livekit_sign_in_tag(sign_in: Option<&str>) -> String {
    let Some(sign_in) = sign_in else {
        return "none".into();
    };
    let digest = Sha256::digest(format!("wabi-livekit-sign-in:{sign_in}"));
    digest[..8].iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Matches every device of one account. The last colon keeps user 4 away from 42.
pub fn livekit_account_prefix(user_id: i64) -> String {
    format!("user:{user_id}:")
}

/// Matches every device of one sign-in.
pub fn livekit_sign_in_prefix(user_id: i64, sign_in: Option<&str>) -> String {
    format!("{}signin:{}:", livekit_account_prefix(user_id), livekit_sign_in_tag(sign_in))
}

/// The name one device joins a LiveKit room with: its account, the sign-in it
/// came from, and the socket. The sign-in stays the same when the connection to
/// Wabi drops and comes back, so a sign-out still finds the device.
pub fn livekit_device_identity(user_id: i64, sign_in: Option<&str>, socket_id: &str) -> String {
    let mut hasher = DefaultHasher::new();
    socket_id.hash(&mut hasher);
    format!("{}device:{:016x}", livekit_sign_in_prefix(user_id, sign_in), hasher.finish())
}

/// Queue a permission refresh in this room and in the voice rooms under it, where
/// a staff mute or deafen of this room also holds.
pub async fn refresh_participant_permissions(
    state: &Arc<AppState>,
    channel_id: &str,
    user_id: i64,
) -> Result<(), String> {
    // The room itself first: a problem below must not keep it from its update.
    let mut outcome = refresh_room_permissions(state, channel_id, user_id).await;
    let below = state.wdb.voice_descendants(channel_id).await
        .map_err(|error| format!("Rooms under this one could not be read: {error}"))?;
    for room in below {
        outcome = outcome.and(refresh_room_permissions(state, &room, user_id).await);
    }
    outcome
}

/// Queue a permission refresh for the current broker's account identity.
///
/// Missing/closed/unassigned or non-LiveKit rooms are a successful no-op.
/// The caller serializes the durable moderation change and this queue write
/// with voice admission; this helper must not reacquire that membership gate.
/// A queued UpdateParticipant job is best effort, not a revocation receipt.
pub(crate) async fn refresh_room_permissions(
    state: &Arc<AppState>,
    channel_id: &str,
    user_id: i64,
) -> Result<(), String> {
    if user_id <= 0 {
        return Err("Invalid media participant identity".into());
    }
    let Some(room) = state.media_registry.find_by_channel(channel_id).await else {
        return Ok(());
    };
    let Some(node_id) = room.assigned_node_id.clone() else {
        return Ok(());
    };
    let Some(record) = media_node_catalog::global(&state.config.data_dir)
        .get(&node_id)
        .await
    else {
        return Ok(());
    };
    if record.advertisement.provider != "livekit" {
        return Ok(());
    }

    let server_muted = state.wdb.is_user_muted(channel_id, user_id as u64).await;
    let server_deafened = state.wdb.is_user_deafened(channel_id, user_id as u64).await;
    // Somebody who is timed out is not in the call at all; should a device
    // still be there, it neither speaks nor hears.
    let timed_out = crate::channel_access::active_timeout(state, channel_id, user_id).await
        .ok().map(|timeout| timeout.is_some());

    // A corrupt read must not reuse a formerly permissive cached grant.
    // Queue a deny-all update for the current account identity, then report
    // the failure so moderation cannot falsely confirm successful enforcement.
    let unavailable = server_muted.is_err() || server_deafened.is_err() || timed_out.is_none();
    let server_muted = server_muted.unwrap_or(true);
    let server_deafened = server_deafened.unwrap_or(true);
    let timed_out = timed_out.unwrap_or(true);
    let can_publish = !unavailable && !server_muted && !timed_out;
    let sources = if can_publish {
        serde_json::json!(["microphone", "camera", "screen_share", "screen_share_audio"])
    } else {
        serde_json::json!([])
    };
    // A registry entry alone cannot recover an expired connection's grant.
    // Scope to this Authority and retain only its current live devices.
    let live_devices = state
        .socket_io()
        .map(|io| {
            io.sockets()
                .into_iter()
                .filter_map(|socket| {
                    let identity = socket.extensions.get::<crate::socketio::SioIdentity>()?;
                    (identity.user_id == user_id)
                        .then(|| (socket.id.to_string(), identity.sign_in.clone()))
                })
                .collect::<std::collections::HashMap<_, _>>()
        })
        .unwrap_or_default();
    let devices =
        crate::api::voice_policy::account_admissions(&state.config.data_dir, channel_id, user_id)
            .into_iter()
            .filter_map(|device| {
                let sign_in = live_devices.get(&device.socket_id)?;
                let identity = livekit_device_identity(user_id, sign_in.as_deref(), &device.socket_id);
                Some((identity, device.listening_only))
            })
            .collect::<Vec<_>>();
    let identities = std::iter::once((format!("user:{user_id}"), false)).chain(devices);
    for (identity, listening_only) in identities {
        let device_publish = can_publish && !listening_only;
        let payload = serde_json::json!({
            "operation": "update_participant_permissions",
            "tenantNamespace": room.tenant_namespace,
            "roomId": room.room_id,
            "externalRoomName": room.external_room_name,
            "channelId": room.channel_id,
            "assignedNodeId": node_id,
            "identity": identity,
            "grants": {
                "canPublish": device_publish,
                "canSubscribe": !unavailable && !server_deafened && !timed_out,
                "canPublishData": !unavailable,
                "canPublishSources": if device_publish { sources.clone() } else { serde_json::json!([]) },
            }
        });
        state
            .job_queue
            .submit(SubmitJobRequest {
                kind: JobKind::MediaRelay,
                payload,
                max_retries: 2,
            })
            .await;
    }
    if unavailable {
        Err("Voice restrictions could not be read; a deny-all permission update was queued".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_identity_is_stable_and_separates_tabs() {
        assert_eq!(
            livekit_device_identity(7, None, "a"),
            livekit_device_identity(7, None, "a")
        );
        assert_ne!(
            livekit_device_identity(7, None, "a"),
            livekit_device_identity(7, None, "b")
        );
        assert_ne!(
            livekit_device_identity(7, None, "a"),
            livekit_device_identity(8, None, "a")
        );
    }
}
