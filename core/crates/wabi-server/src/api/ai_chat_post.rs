//! A chat post that nobody called for, with pictures, over a Wabi-hosted AI connection.
//!
//! Two tools. `prepare_chat_picture` begins an upload, whose bytes go to the resumable
//! upload endpoint; `post_in_chat` puts the text and the pictures in one message. They
//! work where the AI may post without a call: in an Announcement channel it was picked
//! for (`server_center`), or where the owner allowed unprompted posts. Every check is
//! that of `bots::post_as_bot`, and the picture step asks it too, so that nobody puts a
//! file where they could not post.
use super::{ai_connect::Member, ai_gallery, bots, upload};
use crate::{auth_extractor::AuthUser, error::{AppError, Result}, state::AppState};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/chat-post-tools.json");

pub(super) fn handles(name: &str) -> bool {
    matches!(name, "prepare_chat_picture" | "post_in_chat")
}

pub(super) async fn call(
    state: Arc<AppState>,
    bot: AuthUser,
    member: Member,
    channel: String,
    name: &str,
    args: Value,
    origin: String,
) -> Result<Value> {
    let invalid = |_| AppError::BadRequest("Invalid tool arguments".into());
    if name == "post_in_chat" {
        let mut post: bots::BotSendMessageRequest =
            serde_json::from_value(json!({ "channel_id": channel, "content": args["text"] })).map_err(invalid)?;
        if let Some(pictures) = args.get("pictures") {
            post.pictures = serde_json::from_value(pictures.clone()).map_err(invalid)?;
        }
        let shown = post.pictures.len();
        let Json(sent) = bots::post_as_bot(state, bot, post, Some(member)).await?;
        return Ok(json!({ "messageId": sent.message_id, "pictures": shown }));
    }
    let membership = state.membership_gate.clone().read_owned().await;
    let credential = bots::admit_unasked(&state, &bot, &channel, member).await?;
    let operation_state = state.clone();
    credential.run(&state, async move {
        let _membership = membership;
        let request = ai_gallery::picture_request(&args, channel, false)?;
        let prepared = upload::start_upload(&operation_state, &bot, request, Some(upload::PreparedFor::ChatPost(member.id))).await?;
        ai_gallery::receipt(prepared, &origin)
    }).await
}
