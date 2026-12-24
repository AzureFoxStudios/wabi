//! Helper node registry API.
//!
//! Phase 1 routes are authority-owned helper-node management. They are not
//! federation and not the old `wabi-mesh` addon.

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{sync::Arc, time::Duration};

use crate::{
    api::media_node_catalog::MediaNodeAdvertisement,
    auth_extractor::authenticate_access_token,
    error::{AppError, Result},
    nodes::{
        grants_call_relay, JoinNodeRequest, JoinNodeResponse, NodeCapability, NodeHeartbeatRequest, NodePairingToken,
        NodeRegistryError,
    },
    state::AppState,
};

const NODE_SECRET_HEADER: &str = "x-wabi-node-secret";

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(list_nodes))
        .route(
            "/pairing-tokens",
            get(list_pairing_tokens).post(create_pairing_token),
        )
        .route("/join", post(join_node))
        .route("/media-advertisements", get(list_media_advertisements))
        .route("/{node_id}/heartbeat", post(record_heartbeat))
        .route(
            "/{node_id}/media-advertisement",
            post(record_media_advertisement),
        )
        .route("/{node_id}/revoke", post(revoke_node))
        .with_state(state)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePairingTokenRequest {
    label: String,
    capabilities: Vec<NodeCapability>,
    #[serde(default = "default_pairing_ttl_seconds")]
    ttl_seconds: u64,
}

fn default_pairing_ttl_seconds() -> u64 {
    15 * 60
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NodesResponse<T> {
    items: Vec<T>,
}

async fn list_nodes(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    require_admin(&state, &headers).await?;
    let nodes = state.node_registry.list_nodes().await;
    let rooms = state.media_registry.list_rooms().await;
    let workload: Vec<_> = nodes.iter().map(|node| {
        let assigned = rooms.iter().filter(|room| room.assigned_node_id.as_deref() == Some(node.node_id.as_str()) && !matches!(room.status, crate::media::MediaRoomStatus::Closed)).count();
        let active = rooms.iter().filter(|room| room.assigned_node_id.as_deref() == Some(node.node_id.as_str()) && matches!(room.status, crate::media::MediaRoomStatus::Active)).count();
        json!({"nodeId":node.node_id,"assignedMediaRooms":assigned,"reportedActiveMediaRooms":active})
    }).collect();
    Ok(Json(
        json!({ "nodes": nodes, "workload": workload, "observedAt": chrono::Utc::now().to_rfc3339() }),
    ))
}

async fn list_media_advertisements(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>> {
    require_admin(&state, &headers).await?;
    Ok(Json(json!({ "mediaNodes": state.media_nodes.list().await })))
}

async fn list_pairing_tokens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<NodesResponse<NodePairingToken>>> {
    let actor = require_admin(&state, &headers).await?;
    let mut items = state.node_registry.list_pairing_tokens().await;
    // Under "the owner alone" an admin sees that a call helper code exists, not
    // its text.
    if !state.is_owner(actor).await && !state.admins_may_add_call_helpers().await {
        for item in items.iter_mut().filter(|item| item.grants_call_relay()) {
            item.token.clear();
        }
    }
    Ok(Json(NodesResponse { items }))
}

async fn create_pairing_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreatePairingTokenRequest>,
) -> Result<Json<NodePairingToken>> {
    let actor = require_admin(&state, &headers).await?;
    // Held until the code is saved, so a switch to "the owner alone" either
    // comes first and refuses it or comes after and cancels it.
    let _rule = state.node_registry.hold_call_helper_rule().await;
    if grants_call_relay(&req.capabilities)
        && !state.is_owner(actor).await
        && !state.admins_may_add_call_helpers().await
    {
        return Err(AppError::Forbidden(
            "Only the server owner can add call helper machines on this server".into(),
        ));
    }
    let token = state
        .node_registry
        .create_pairing_token_by(
            req.label,
            req.capabilities,
            Duration::from_secs(req.ttl_seconds.max(30).min(24 * 60 * 60)),
            Some(actor),
        )
        .await
        .map_err(registry_error_to_app_error)?;
    Ok(Json(token))
}

async fn join_node(
    State(state): State<Arc<AppState>>,
    Json(req): Json<JoinNodeRequest>,
) -> Result<Json<JoinNodeResponse>> {
    // Held until the code is used, as in `create_pairing_token`.
    let _rule = state.node_registry.hold_call_helper_rule().await;
    let code = state
        .node_registry
        .list_pairing_tokens()
        .await
        .into_iter()
        .find(|code| code.token == req.token);
    if let Some(code) = code {
        // The owner's own code never depends on the settings file. Codes with
        // no recorded maker, or made by a former owner, are not the owner's.
        let made_by_owner = match code.created_by {
            Some(maker) => state.is_owner(maker).await,
            None => false,
        };
        if code.grants_call_relay() && !made_by_owner && !state.admins_may_add_call_helpers().await {
            return Err(AppError::Forbidden(
                "This server accepts call helper machines only from a pairing code its owner made"
                    .into(),
            ));
        }
        // A code is worth what its maker is worth now: one made by an admin who
        // has since been banned or is no longer an admin is refused. The text
        // does not say which.
        if let Some(maker) = code.created_by.filter(|_| !made_by_owner) {
            let banned = match state.get_blacklist().await {
                Some(blacklist) => blacklist.is_user_banned(maker).await.is_some(),
                None => true,
            };
            if banned || !state.is_admin(maker).await {
                return Err(AppError::Forbidden(
                    "This pairing code can no longer be used. Ask for a new one".into(),
                ));
            }
        }
    }
    let mut joined = state
        .node_registry
        .join_with_token(req)
        .await
        .map_err(registry_error_to_app_error)?;
    // Who made the code is for the owner and admins, not for the machine.
    joined.node.paired_by = None;
    Ok(Json(joined))
}

async fn record_heartbeat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(node_id): Path<String>,
    Json(req): Json<NodeHeartbeatRequest>,
) -> Result<Json<serde_json::Value>> {
    let node_secret = require_node_secret(&headers)?;

    let mut node = state
        .node_registry
        .record_heartbeat(&node_id, node_secret, req)
        .await
        .map_err(registry_error_to_app_error)?;
    node.paired_by = None;
    Ok(Json(json!({ "ok": true, "node": node })))
}

async fn record_media_advertisement(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(node_id): Path<String>,
    Json(req): Json<MediaNodeAdvertisement>,
) -> Result<Json<serde_json::Value>> {
    let node_secret = require_node_secret(&headers)?;
    let node = state
        .node_registry
        .authenticate_node(&node_id, node_secret)
        .await
        .map_err(registry_error_to_app_error)?;
    if !node.capabilities.contains(&NodeCapability::MediaRelay) {
        return Err(AppError::BadRequest(
            "node does not advertise media_relay capability".into(),
        ));
    }

    let record = state.media_nodes.upsert(&node_id, req).await?;
    keep_only_if_admitted(&state.node_registry, &state.media_nodes, &node_id, node_secret).await?;
    Ok(Json(json!({ "ok": true, "mediaNode": record })))
}

/// Revoked between the check and the entry: revoking has already cleared the
/// catalog, so what was entered since comes out again.
async fn keep_only_if_admitted(
    registry: &crate::nodes::NodeRegistry,
    catalog: &super::media_node_catalog::MediaNodeCatalog,
    node_id: &str,
    node_secret: &str,
) -> Result<()> {
    let Err(refusal) = registry.authenticate_node(node_id, node_secret).await else { return Ok(()) };
    if let Err(error) = catalog.remove(node_id).await {
        tracing::warn!(node_id, %error, "failed to remove revoked media-node advertisement");
    }
    Err(registry_error_to_app_error(refusal))
}

async fn revoke_node(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(node_id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    require_admin(&state, &headers).await?;
    let node = state
        .node_registry
        .revoke_node(&node_id)
        .await
        .map_err(registry_error_to_app_error)?;
    if let Err(error) = state.media_nodes.remove(&node_id).await {
        tracing::warn!(node_id, %error, "failed to remove revoked media-node advertisement");
    }
    let released = state.media_registry.release_node(&node_id).await;
    if released > 0 {
        tracing::info!(node_id, released, "call rooms of the revoked helper wait for another one");
    }
    Ok(Json(json!({ "ok": true, "node": node })))
}

fn require_node_secret(headers: &HeaderMap) -> Result<&str> {
    headers
        .get(NODE_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::Unauthorized("missing x-wabi-node-secret".into()))
}

/// Require an account access credential and the current administrative role.
async fn require_admin(state: &Arc<AppState>, headers: &HeaderMap) -> Result<i64> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| AppError::Unauthorized("valid auth token required".into()))?;
    let auth = authenticate_access_token(state, token).await?;
    if auth.is_guest || !state.is_admin(auth.user_id).await {
        return Err(AppError::Unauthorized("admin access required".into()));
    }
    Ok(auth.user_id)
}

fn registry_error_to_app_error(error: NodeRegistryError) -> AppError {
    match error {
        NodeRegistryError::PairingTokenNotFound
        | NodeRegistryError::PairingTokenExpired
        | NodeRegistryError::PairingTokenAlreadyUsed
        | NodeRegistryError::InvalidInput(_) => AppError::BadRequest(error.to_string()),
        NodeRegistryError::NodeNotFound => AppError::NotFound(error.to_string()),
        NodeRegistryError::InvalidNodeSecret | NodeRegistryError::NodeRevoked => {
            AppError::Unauthorized(error.to_string())
        }
        NodeRegistryError::Persistence(_) => AppError::Internal(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{api::media_node_catalog::MediaNodeCatalog, nodes::{JoinNodeRequest, NodeReachability, NodeRegistry}};

    /// The order of a revocation that falls between the check and the entry.
    #[tokio::test]
    async fn an_advertisement_entered_after_the_revocation_is_taken_out_again() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, catalog) = (NodeRegistry::new_in_memory("a".into()), MediaNodeCatalog::open(dir.path().to_str().unwrap()));
        let token = registry.create_pairing_token("n".into(), vec![NodeCapability::MediaRelay], Duration::from_secs(60)).await.unwrap().token;
        let node = registry.join_with_token(JoinNodeRequest {
            token, display_name: "n".into(), public_key: "k".into(), reachability: NodeReachability::OutboundOnly, endpoint: None,
        }).await.unwrap();
        let (id, secret) = (node.node.node_id, node.node_secret);
        let entry = || serde_json::from_value::<MediaNodeAdvertisement>(json!({ "provider": "livekit" })).unwrap();

        catalog.upsert(&id, entry()).await.unwrap();
        assert!(keep_only_if_admitted(&registry, &catalog, &id, &secret).await.is_ok());
        assert!(catalog.get(&id).await.is_some(), "a helper in good standing stays");

        registry.revoke_node(&id).await.unwrap();
        catalog.remove(&id).await.unwrap();
        catalog.upsert(&id, entry()).await.unwrap();
        assert!(keep_only_if_admitted(&registry, &catalog, &id, &secret).await.is_err());
        assert!(catalog.get(&id).await.is_none(), "the revoked helper is offered for calls");
    }
}
