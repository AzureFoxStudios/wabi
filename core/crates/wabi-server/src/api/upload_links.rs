//! `POST /api/upload/links` (signed file links) and the owner's settings for
//! them, saved at `/api/admin/policies/upload_links` like the other owner
//! settings. What they mean is in `crate::upload_links`.

use std::sync::Arc;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    state::AppState,
    upload_links::{is_file_name, life_seconds, link_for, LINK_HOURS_DEFAULT, LINK_HOURS_MAX, LINK_HOURS_MIN},
};

const MAX_NAMES: usize = 200;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinksInput {
    names: Vec<String>,
}

/// Links for up to 200 files. It does not say whether a file exists, and it
/// checks no room: any signed-in account may open any file it can name.
///
/// `secondsLeft` is by the server's clock, so a device whose own clock is
/// wrong still renews in time.
pub async fn sign(auth: AuthUser, State(state): State<Arc<AppState>>, Json(input): Json<LinksInput>) -> Result<Json<Value>> {
    if auth.is_bot {
        return Err(AppError::Forbidden("A bot opens files with its own key and needs no link".into()));
    }
    if input.names.is_empty() || input.names.len() > MAX_NAMES || !input.names.iter().all(|name| is_file_name(name)) {
        return Err(AppError::BadRequest(format!("Send 1 to {MAX_NAMES} file names, each as it stands after /uploads/")));
    }
    // A link carries the time of the latest sign-out as its own. Made for a sign-in
    // that this very sign-out ended, it would open files for hours after it.
    let credential = auth.admit_current(&state).await?;
    let policy = state.upload_links.policy();
    let life = life_seconds(&policy, auth.is_guest);
    let now = chrono::Utc::now().timestamp();
    let link = link_for(&auth, credential.sign_out_cutoff(auth.user_id), life, now);
    let links: Map<String, Value> = link.iter().flat_map(|link| {
        let state = &state;
        input.names.iter().map(move |name| {
            (name.clone(), json!({
                "url": link.address(&state.config.jwt_secret, name),
                "expiresAt": link.expires_at,
                "secondsLeft": link.expires_at - now,
            }))
        })
    }).collect();
    Ok(Json(json!({
        "links": links,
        // A sign-in from before links existed: the app refreshes and asks again.
        "needsRefresh": link.is_none(),
        "plainLinksWork": policy.plain_links_work,
        "linkSeconds": life,
        "renewBeforeSeconds": life / 4,
    })))
}

/// The settings as they hold now, for the admin screen.
pub(super) fn settings_view(state: &AppState) -> Value {
    let policy = state.upload_links.policy();
    let (requests, last, since) = state.upload_links.plain_requests();
    let (changed_by, changed_at) = state.upload_links.changed_by();
    let time = |seconds: i64| chrono::DateTime::from_timestamp(seconds, 0).map(|time| time.to_rfc3339());
    json!({
        "key": "upload_links",
        "config": {
            "plainLinksWork": policy.plain_links_work, "linkHours": policy.link_hours(),
            "changedBy": changed_by, "changedAt": changed_at,
        },
        "defaults": defaults(),
        "plainLinkRequestsSinceStart": requests,
        "lastPlainLinkRequestAt": last.and_then(time),
        "countingSince": time(since),
        "fileState": policy.worst_state().word(),
        "linkHoursBounds": { "min": LINK_HOURS_MIN, "max": LINK_HOURS_MAX, "default": LINK_HOURS_DEFAULT },
    })
}

pub(super) fn defaults() -> Value {
    json!({ "plainLinksWork": true, "linkHours": LINK_HOURS_DEFAULT })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SettingsInput {
    #[serde(default)]
    plain_links_work: Option<bool>,
    #[serde(default)]
    link_hours: Option<Value>,
}

/// Save one or both settings. The caller is the owner (`save_policy` asks
/// before and after the body arrives). Opening files further, by plain links or
/// by a longer life, needs the owner's password again.
pub(super) async fn save(state: &AppState, headers: &HeaderMap, actor: i64, body: Value) -> Response {
    let refuse = |message: &str| super::payments::json_error(StatusCode::BAD_REQUEST, message);
    let hours_message = format!("linkHours must be a whole number of hours from {LINK_HOURS_MIN} to {LINK_HOURS_MAX}");
    let input = match serde_json::from_value::<SettingsInput>(body) {
        Ok(input) if input.plain_links_work.is_some() || input.link_hours.is_some() => input,
        _ => return refuse(r#"Send {"plainLinksWork": true|false}, {"linkHours": 1 to 168}, or both"#),
    };
    let hours = match input.link_hours.map(|hours| {
        hours.as_u64().filter(|hours| (LINK_HOURS_MIN..=LINK_HOURS_MAX).contains(hours))
    }) {
        Some(None) => return refuse(&hours_message),
        hours => hours.flatten(),
    };
    let _saving = state.upload_links.saving.lock().await;
    let now = state.upload_links.policy();
    let plain = input.plain_links_work.unwrap_or(now.plain_links_work);
    let hours = hours.unwrap_or(now.link_hours());
    if (plain && !now.plain_links_work) || hours > now.link_hours() {
        if let Err(refusal) = super::admin::require_fresh_stepup(headers, state, actor).await {
            return refusal;
        }
    }
    if let Err(error) = state.upload_links.save(plain, hours, actor) {
        tracing::error!(%error, "the file link settings could not be saved");
        return super::payments::json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The file link settings could not be saved. Nothing changed. Check the server log and the free disk space.",
        );
    }
    tracing::info!(actor, plain_links_work = plain, link_hours = hours, "file link settings saved");
    // Every app asks for its links again. It carries no value.
    if let Some(io) = state.socket_io() {
        let _ = io.broadcast().emit("upload-links-updated", &json!({})).await;
    }
    Json(settings_view(state)).into_response()
}
