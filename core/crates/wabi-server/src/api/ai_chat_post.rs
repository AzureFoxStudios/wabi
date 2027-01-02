//! A chat post that nobody called for, over a Wabi-hosted AI connection.
//!
//! `post_in_chat` puts a text and the files that came through `ai_files` in one message. It works
//! where the AI may post without a call: in an Announcement channel it was picked for
//! (`server_center`), or where the owner allowed unprompted posts. Every check is that of
//! `bots::post_as_bot`.
use super::{ai_connect::Member, ai_files, bots};
use crate::{auth_extractor::AuthUser, error::Result, state::AppState};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/chat-post-tools.json");

pub(super) fn handles(name: &str) -> bool {
    name == "post_in_chat"
}

pub(super) async fn call(state: Arc<AppState>, bot: AuthUser, member: Member, channel: String, args: Value) -> Result<Value> {
    let post = bots::BotSendMessageRequest::from_an_ai(channel, &args, None);
    let Json(sent) = bots::post_as_bot(state, bot, post, Some(member)).await?;
    Ok(json!({ "messageId": sent.message_id, "files": ai_files::named(&args).len() }))
}
