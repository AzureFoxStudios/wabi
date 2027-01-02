use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;
use serde_json::{json, Value};

use crate::auth_extractor::AuthUser;
use crate::error::AppError;
use crate::state::AppState;
use crate::writing_limits::{self, Words};
use wabidb::engine::wabi_store::WabiStore;

pub fn routes(state: Arc<AppState>) -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route("/{channel_id}", axum::routing::get(list_incidents).post(create_incident))
        .route(
            "/{channel_id}/{incident_id}",
            axum::routing::get(get_incident).put(update_incident),
        )
        .route(
            "/{channel_id}/{incident_id}/resolve",
            axum::routing::post(resolve_incident),
        )
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), crate::channel_access::require_channel_with_read_gate))
        .with_state(state)
}

/// The status of an incident whose DM was erased. There is no delete for one;
/// it is emptied and counts as gone.
pub(crate) const ERASED: &str = "erased";

pub(crate) fn erased(incident: &wabidb::domain::Incident) -> bool {
    incident.status == ERASED && incident.title.is_empty() && incident.description.is_empty()
}

/// The incident, unless it is from before this person deleted the DM.
async fn incident_for(state: &AppState, user_id: i64, channel_id: &str, incident_id: &str) -> Result<Option<wabidb::domain::Incident>, AppError> {
    let Some(incident) = state.wdb.get_incident(channel_id, incident_id).await? else { return Ok(None) };
    if erased(&incident) {
        return Ok(None);
    }
    let hidden = crate::channel_access::made_before_delete(state, user_id, channel_id, incident.created_at_micros).await?;
    Ok((!hidden).then_some(incident))
}

async fn list_incidents(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let cutoff = crate::channel_access::dm_cutoff_of(&state, auth.user_id, &channel_id).await?;
    let mut incidents = state.wdb.list_incidents(&channel_id).await?;
    incidents.retain(|incident| !erased(incident) && !crate::ai_spaces::is_hidden(cutoff, incident.created_at_micros));
    Ok(Json(json!({ "incidents": incidents })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateIncidentPayload {
    title: String,
    description: String,
    severity: String,
}

async fn create_incident(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<CreateIncidentPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "incident_create").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Incidents").await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            let words = Words { names: vec![&payload.title, &payload.severity], body: &payload.description };
            writing_limits::admit_entry(&state, auth.user_id, words, "", None).await?;
            let incident_id = state
                .wdb
                .create_incident(
                    &channel_id,
                    &payload.title,
                    &payload.description,
                    &payload.severity,
                    auth.user_id as u64,
                )
                .await?;
            let incident = state
                .wdb
                .get_incident(&channel_id, &incident_id)
                .await?
                .ok_or_else(|| {
                    AppError::Internal("incident created but not found in projection".into())
                })?;
            Ok(Json(json!(incident)))
        })
        .await
}

async fn get_incident(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, incident_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let incident = incident_for(&state, auth.user_id, &channel_id, &incident_id)
        .await?
        .ok_or_else(|| AppError::NotFound("incident not found".into()))?;
    Ok(Json(json!(incident)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateIncidentPayload {
    title: Option<String>,
    description: Option<String>,
    severity: Option<String>,
    status: Option<String>,
    assigned_user_id: Option<u64>,
}

/// A field sent back as it is now is no change. Somebody else may be changing it right now.
fn news<T: PartialEq>(sent: Option<T>, now: &T) -> Option<T> {
    sent.filter(|sent| sent != now)
}

async fn update_incident(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, incident_id)): Path<(String, String)>,
    Json(payload): Json<UpdateIncidentPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "incident_edit").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Incidents").await?;
            let existing = incident_for(&state, auth.user_id, &channel_id, &incident_id)
                .await?
                .ok_or_else(|| AppError::NotFound("incident not found".into()))?;
            let change = wabidb::domain::IncidentUpdate {
                title: news(payload.title, &existing.title),
                description: news(payload.description, &existing.description),
                severity: news(payload.severity, &existing.severity),
                status: news(payload.status, &existing.status),
                assigned_user_id: news(payload.assigned_user_id.map(Some), &existing.assigned_user_id),
            };
            // The assignee may move an incident along, but only the reporter
            // or a moderator may replace the text shown under the reporter.
            let changes_text = change.title.is_some() || change.description.is_some();
            if changes_text || existing.assigned_user_id != Some(auth.user_id as u64) {
                crate::api::gallery::require_author_or_moderator(
                    &state,
                    &auth,
                    &channel_id,
                    existing.reporter_user_id,
                    None,
                )
                .await?;
            }
            if change == wabidb::domain::IncidentUpdate::default() {
                return Ok(Json(json!(existing)));
            }
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            let before = Words { names: vec![&existing.title, &existing.severity, &existing.status], body: &existing.description };
            let after = Words {
                names: vec![
                    change.title.as_deref().unwrap_or(&existing.title),
                    change.severity.as_deref().unwrap_or(&existing.severity),
                    change.status.as_deref().unwrap_or(&existing.status),
                ],
                body: change.description.as_deref().unwrap_or(&existing.description),
            };
            writing_limits::admit_entry(&state, auth.user_id, after, "", Some(before)).await?;
            state.wdb.update_incident(&channel_id, &incident_id, change, auth.user_id as u64).await?;
            let incident = state
                .wdb
                .get_incident(&channel_id, &incident_id)
                .await?
                .ok_or_else(|| AppError::NotFound("incident not found".into()))?;
            Ok(Json(json!(incident)))
        })
        .await
}

async fn resolve_incident(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, incident_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "incident_resolve").await?;
            let existing = incident_for(&state, auth.user_id, &channel_id, &incident_id)
                .await?
                .ok_or_else(|| AppError::NotFound("incident not found".into()))?;
            if existing.assigned_user_id != Some(auth.user_id as u64) {
                crate::api::gallery::require_author_or_moderator(
                    &state,
                    &auth,
                    &channel_id,
                    existing.reporter_user_id,
                    None,
                )
                .await?;
            }
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            state
                .wdb
                .resolve_incident(&channel_id, &incident_id, auth.user_id as u64)
                .await?;
            let incident = state
                .wdb
                .get_incident(&channel_id, &incident_id)
                .await?
                .ok_or_else(|| AppError::NotFound("incident not found".into()))?;
            Ok(Json(json!(incident)))
        })
        .await
}
