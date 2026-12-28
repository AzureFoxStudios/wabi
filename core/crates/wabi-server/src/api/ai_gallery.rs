//! Gallery tools for Wabi-hosted AI connections. The MCP call arranges an
//! upload; the existing resumable upload endpoint receives the file bytes.
use super::{ai_connect::Member, albums, upload};
use crate::{auth_extractor::AuthUser, channel_access, error::{AppError, Result}, state::AppState};
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::domain::ChannelKind;

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/gallery-tools.json");

pub(super) fn handles(name: &str) -> bool {
    matches!(name, "list_gallery" | "prepare_gallery_image" | "publish_gallery_image")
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
    let membership = state.membership_gate.clone().read_owned().await;
    member.require_allowed(&state).await?;
    // Every check of a member's own AI asks for its keeper too, without telling the
    // AI what is the matter with them.
    if member.keeps.is_none() {
        if name == "list_gallery" {
            channel_access::require_access(&state, member.id, &channel).await?;
        } else {
            channel_access::require_participation(&state, member.id, &channel).await?;
        }
    }
    let room = channel_access::require_access(&state, bot.user_id, &channel).await?;
    // A project has its own Gallery tab.
    if !matches!(room.channel_kind, ChannelKind::Gallery | ChannelKind::Planning | ChannelKind::Lore) {
        return Err(AppError::BadRequest("Choose a room of kind gallery, planning or lore from list_rooms".into()));
    }
    let credential = bot.admit_current(&state).await?;
    if name == "list_gallery" {
        return albums::list_for_gallery(
            &state, &channel, args["albumId"].as_str(),
            args["offset"].as_u64().unwrap_or(0) as usize,
            args["limit"].as_u64().unwrap_or(25) as usize,
        ).await;
    }
    let finish = name == "publish_gallery_image";
    let operation_state = state.clone();
    credential.run(&state, async move {
        let _membership = membership;
        if finish {
            return upload::publish_gallery_upload(
                &operation_state, &bot, member.id, &channel,
                args["uploadId"].as_str().unwrap_or_default().to_owned(),
                args["uploadToken"].as_str().unwrap_or_default().to_owned(),
                args["caption"].as_str(),
                args["spoiler"].as_bool().unwrap_or(false),
            ).await;
        }
        let request = picture_request(&args, channel, true)?;
        let prepared = upload::start_upload(&operation_state, &bot, request, Some(upload::PreparedFor::Gallery(member.id))).await?;
        receipt(prepared, &origin)
    }).await
}

/// An upload of one picture, from the arguments of a tool that prepares it.
pub(super) fn picture_request(args: &Value, channel_id: String, for_album: bool) -> Result<upload::InitUploadRequest> {
    let file_name = args["fileName"].as_str().unwrap_or_default().trim();
    if file_name.is_empty() || file_name == "." || file_name == ".."
        || file_name.contains(['/', '\\']) || file_name.chars().any(char::is_control)
    {
        return Err(AppError::BadRequest("Supply the image filename without a directory".into()));
    }
    let mime = args["mimeType"].as_str().unwrap_or_default();
    if !matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
        return Err(AppError::BadRequest("Choose a PNG, JPEG, GIF or WebP image".into()));
    }
    Ok(upload::InitUploadRequest {
        upload_id: None,
        file_name: file_name.into(),
        file_size: args["fileSize"].as_u64().unwrap_or_default(),
        mime_type: mime.into(),
        channel_id,
        for_album,
    })
}

/// What the AI needs to send the bytes itself.
pub(super) fn receipt(prepared: upload::InitUploadResponse, origin: &str) -> Result<Value> {
    let mut receipt = serde_json::to_value(prepared).map_err(|error| AppError::Internal(error.to_string()))?;
    let id = receipt["uploadId"].as_str().unwrap_or_default().to_owned();
    receipt["chunkUrl"] = json!(format!("{origin}/api/upload/resumable/chunk?uploadId={id}&offset="));
    receipt["chunkBytes"] = json!(upload::MAX_RESUMABLE_CHUNK_BYTES);
    Ok(receipt)
}
