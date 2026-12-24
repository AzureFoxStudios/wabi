//! A line in the bot log for what a bot wrote outside chat (`crate::bot_policy`).
//!
//! Ids only: which bot, which room, which post, page or card. Never a title or a
//! text. The line is written after the write has let go of every lock, because
//! the log can be busy (the owner reading it holds it). It is also written when
//! the caller hangs up in the middle, and a log that cannot be written changes
//! nothing about the answer.

use std::{future::Future, sync::Arc};

use axum::Json;
use serde_json::Value;

use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    bot_surface_limits::{WAIT_FOR_THREAD, WAIT_IN_THREAD, WRITE_LIMIT},
    channel_access::ChannelMutationGuard,
    error::{AppError, Result},
    state::AppState,
};

/// Which post, page or card a write was about.
pub(crate) enum Target {
    Known(&'static str, String),
    /// The id is in this field of the answer.
    Answered(&'static str, &'static str),
}

/// What one of the limits said no to. Every other refusal stays out of the log:
/// it can come from a path the caller made up.
fn limit_reason<T>(result: &Result<T>) -> Option<&'static str> {
    match result {
        Err(AppError::TooManyRequests(why)) if why == WRITE_LIMIT => Some("room_write_limit"),
        Err(AppError::Forbidden(why)) if why == WAIT_IN_THREAD || why == WAIT_FOR_THREAD => Some("waiting_for_a_person"),
        _ => None,
    }
}

/// Do `work`, which gives back its locks when it ends, then write the line that
/// `line` makes of its answer. `refused` is the line for a limit's refusal.
pub(crate) async fn logged<T: Send + 'static>(
    state: &Arc<AppState>,
    refused: AuditEvent,
    work: impl Future<Output = Result<T>> + Send + 'static,
    line: impl FnOnce(&T) -> Option<AuditEvent> + Send + 'static,
) -> Result<T> {
    let state = state.clone();
    // On its own, so that a caller who hangs up does not lose the line.
    tokio::spawn(async move {
        let result = work.await;
        if let Some(reason) = limit_reason(&result) {
            state.bot_policy.record_refusal(refused.reason(reason)).await;
        } else if let Some(line) = result.as_ref().ok().and_then(line) {
            state.bot_policy.record(line).await;
        }
        result
    })
    .await
    .map_err(|error| AppError::Internal(format!("bot write task failed: {error}")))?
}

/// How the switch of a DM or group (`api::conversation_bots`) names this write.
fn kind_of(event: &str) -> &'static str {
    match event {
        "forum_thread_created" => "forum_thread",
        "forum_post_created" => "forum_post",
        "forum_post_edited" => "forum_edit",
        "forum_post_deleted" => "forum_delete",
        "forum_solution_marked" => "forum_solution",
        "forum_post_voted" => "forum_vote",
        "wiki_page_created" => "wiki_create",
        "wiki_page_edited" => "wiki_edit",
        "wiki_page_deleted" => "wiki_delete",
        _ => "other",
    }
}

/// `ChannelMutationGuard::run` for a write to a forum, a wiki or a card. A
/// person's write is only run. In a DM or group the line is `workspace_write`,
/// without the id of what was written.
pub(crate) async fn run(
    state: &Arc<AppState>,
    auth: &AuthUser,
    admission: ChannelMutationGuard,
    channel: &str,
    event: &'static str,
    target: Target,
    operation: impl Future<Output = Result<Json<Value>>> + Send + 'static,
) -> Result<Json<Value>> {
    if !auth.is_bot {
        return admission.run(state, operation).await;
    }
    let (bot, channel) = (auth.user_id as u64, channel.to_owned());
    let refused = AuditEvent::new(bot, "write_refused").channel(&channel);
    let private = crate::channel_access::is_private_chat_id(state, &channel).await.unwrap_or(true);
    let operation_state = state.clone();
    let work = async move { admission.run(&operation_state, operation).await };
    logged(state, refused, work, move |Json(answer)| {
        let (kind, id) = match target {
            Target::Known(kind, id) => (kind, id),
            Target::Answered(kind, field) => (kind, answer[field].as_str().unwrap_or_default().to_owned()),
        };
        Some(if private {
            AuditEvent::new(bot, "workspace_write").channel(&channel).reason(kind_of(event))
        } else {
            AuditEvent::new(bot, event).channel(&channel).target(kind, &id)
        })
    })
    .await
}
