//! A forum's labels, scores and awards; the rules are in `crate::forum_extras`.
//! The routes hang below `/forum/{channel_id}` in `api::forum`.

use std::{collections::{HashMap, HashSet}, sync::Arc};

use axum::{extract::{Path, State}, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use super::forum::{can_moderate, hidden_before, live_post};
use crate::{
    auth_extractor::AuthUser,
    channel_access::{self, is_conversation},
    error::AppError,
    forum_extras::{self, Award, Label},
    state::AppState,
    writing_limits::{self, Words},
};

/// Staff keep the labels of a shared forum. A private chat has none of its own.
async fn may_set_labels(state: &AppState, auth: &AuthUser, channel_id: &str) -> Result<bool, AppError> {
    let channel = channel_access::require_access(state, auth.user_id, channel_id).await?;
    Ok(!auth.is_guest && !auth.is_bot && !is_conversation(channel.channel_kind)
        && (state.is_admin(auth.user_id).await || state.has_role(auth.user_id, "Moderator").await))
}

pub(super) async fn read(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let cutoff = hidden_before(&state, &auth, &channel_id).await?;
    let all = forum_extras::overview(&state).await?;
    let shown: HashMap<&str, u64> = all.posts.values()
        .filter(|post| post.channel_id == channel_id && !crate::ai_spaces::is_hidden(cutoff, post.created_at_micros))
        .map(|post| (post.post_id.as_str(), post.author_user_id))
        .collect();
    // Only who writes here, so that the list never names somebody the reader cannot see.
    let people: serde_json::Map<String, Value> = shown.values().collect::<HashSet<_>>().into_iter()
        .filter_map(|account| all.people.get(account).map(|standing| (account.to_string(),
            json!({ "score": standing.score(), "useful": standing.useful, "solved": standing.solved, "awards": standing.awards }))))
        .collect();
    let mut awards = Vec::new();
    for award in all.awards.iter().filter(|award| shown.contains_key(award.post_id.as_str())) {
        awards.push(json!({
            "id": award.id, "threadId": award.thread_id, "postId": award.post_id, "givenBy": award.given_by, "why": award.why, "atMicros": award.at_micros,
            "canRemove": can_moderate(&state, &auth, &channel_id, award.given_by, None).await?,
        }));
    }
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, all.awards.iter()
            .filter(|award| shown.contains_key(award.post_id.as_str())).map(|award| award.given_by as i64)).await;
    }
    let gives = !auth.is_guest && !auth.is_bot;
    Ok(Json(json!({
        "labels": forum_extras::labels(&state, &channel_id),
        "canSetLabels": may_set_labels(&state, &auth, &channel_id).await?,
        "people": people,
        "awards": awards,
        "toGive": if gives { all.to_give(auth.user_id as u64) } else { 0 },
        "unreadable": all.unreadable,
    })))
}

#[derive(Debug, Deserialize)]
pub(super) struct LabelsPayload {
    labels: Vec<Label>,
}

pub(super) async fn set_labels(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<LabelsPayload>,
) -> Result<Json<Value>, AppError> {
    let _admission = channel_access::admit_mutation(&state, &auth).await?;
    if !may_set_labels(&state, &auth, &channel_id).await? {
        return Err(AppError::Forbidden("Only moderators, admins and the owner can set a forum's labels".into()));
    }
    let labels = forum_extras::checked_labels(payload.labels)?;
    forum_extras::set_labels(&state, &channel_id, labels.clone())?;
    state.wdb.note_forum_change(&channel_id);
    Ok(Json(json!({ "labels": labels })))
}

#[derive(Debug, Deserialize)]
pub(super) struct AwardPayload {
    why: String,
}

pub(super) async fn give(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id, post_id)): Path<(String, String, String)>,
    Json(payload): Json<AwardPayload>,
) -> Result<Json<Value>, AppError> {
    if auth.is_guest || auth.is_bot {
        return Err(AppError::Forbidden("Only members can give an award".into()));
    }
    let _admission = channel_access::admit_mutation(&state, &auth).await?;
    let channel = super::conversation_bots::require_contribution_write(&state, auth.user_id, false, &channel_id, "forum_award").await?;
    if is_conversation(channel.channel_kind) {
        return Err(AppError::BadRequest("Awards are for forums everybody shares, not for private chats".into()));
    }
    let _encryption_policy = super::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Awards").await?;
    let why = payload.why.trim();
    if why.is_empty() {
        return Err(AppError::BadRequest("Say in a few words what was good about the post".into()));
    }
    if why.chars().count() > forum_extras::MAX_WHY_CHARS {
        return Err(AppError::BadRequest(format!("The reason can have at most {} characters", forum_extras::MAX_WHY_CHARS)));
    }
    let post = live_post(&state, &auth, &channel_id, &thread_id, &post_id).await?;
    let giver = auth.user_id as u64;
    let owner = (*state.owner_user_id.read().await).unwrap_or_default() as u64;
    let to_own_ai = state.bot_registry.is_bot(post.author_user_id).await
        && crate::forum_votes::person_behind(&state, post.author_user_id, owner) == Some(giver);
    if post.author_user_id == giver || to_own_ai {
        return Err(AppError::BadRequest("An award is for somebody else's post".into()));
    }
    writing_limits::admit(&state, auth.user_id, Words { names: vec![], body: why }, None).await?;
    let all = forum_extras::overview(&state).await?;
    let award = Award {
        id: uuid::Uuid::new_v4().simple().to_string(),
        channel_id: channel_id.clone(), thread_id, post_id,
        given_by: giver, to_user: post.author_user_id,
        why: why.to_owned(), at_micros: chrono::Utc::now().timestamp_micros(), removed: false,
    };
    let id = award.id.clone();
    forum_extras::give(&state.forum_extras, award, all.people.get(&giver).map_or(0, |standing| standing.solved))?;
    state.wdb.note_forum_change(&channel_id);
    Ok(Json(json!({ "id": id, "toGive": all.to_give(giver).saturating_sub(1) })))
}

/// Staff take an award off, for example when the reason is an insult.
pub(super) async fn take_off(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let _admission = channel_access::admit_mutation(&state, &auth).await?;
    let award = forum_extras::find(&state, &id)
        .filter(|award| award.channel_id == channel_id)
        .ok_or_else(|| AppError::NotFound("award not found".into()))?;
    if auth.is_bot || !can_moderate(&state, &auth, &channel_id, award.given_by, None).await? {
        return Err(AppError::Forbidden("Only staff who outrank the person who gave it can take an award off".into()));
    }
    forum_extras::take_off(&state, &id)?;
    state.wdb.note_forum_change(&channel_id);
    Ok(Json(json!({ "removed": true })))
}
