//! The owner says that the server goes down for an update soon (`crate::downtime`).
//!
//! - PUT    /api/downtime  {inSeconds, forSeconds}: everybody who is here is told
//! - DELETE /api/downtime  it does not happen after all
//!
//! The operator door has the same two under `/api/operator/downtime`.

use crate::{
    auth_extractor::AuthUser,
    downtime::{Plan, WRONG_PLAN},
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::{rejection::JsonRejection, State},
    routing::put,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/", put(announce).delete(call_off))
}

/// `None` when the plan is outside the limits.
pub(super) fn tell_everyone(state: &AppState, plan: Plan) -> Option<Value> {
    let notice = state.downtime.plan(plan)?;
    tracing::info!(%notice, "Told everyone that this server goes down");
    crate::socketio::send_downtime(state);
    Some(notice)
}

pub(super) fn take_back(state: &AppState) {
    state.downtime.call_off();
    tracing::info!("Took back that this server goes down");
    crate::socketio::send_downtime(state);
}

async fn owner_only(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_bot || auth.is_guest || !state.is_owner(auth.user_id).await {
        return Err(AppError::Forbidden("Only the server owner can say that the server goes down".into()));
    }
    Ok(())
}

async fn announce(State(state): State<Arc<AppState>>, auth: AuthUser, plan: std::result::Result<Json<Plan>, JsonRejection>) -> Result<Json<Value>> {
    owner_only(&state, &auth).await?;
    let notice = plan.ok().and_then(|Json(plan)| tell_everyone(&state, plan));
    Ok(Json(json!({ "downtime": notice.ok_or_else(|| AppError::BadRequest(WRONG_PLAN.into()))? })))
}

async fn call_off(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    owner_only(&state, &auth).await?;
    take_back(&state);
    Ok(Json(json!({ "downtime": null })))
}
