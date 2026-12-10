//! The owner's removal of a file stored in a DM or group the owner is not in
//! (Question 27): "If it's on the server it's fair game", so the owner may
//! revoke it or delete its bytes, but only after a 409 that names the chat and
//! a resend carrying that chat's id, and only once a log line for the attempt
//! is durably on disk. Server rank gives no reach here: this gate is for the
//! owner alone, and it calls no rank helper.
//!
//! The chat checked is the one the upload registry recorded for the file, not
//! every chat its link was posted to. The log is a diagnostic sidecar
//! `<data_dir>/private_file_removals.jsonl`, outside WabiDB; whoever runs the
//! machine can read and edit it. A line records a confirmed attempt, not that
//! the removal finished.

use std::{
    io::{self, Write},
    path::Path,
};

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

use crate::{state::AppState, upload_registry::UploadMeta};

const LOG_FILE: &str = "private_file_removals.jsonl";

/// A confirmed removal of a file stored in a private chat the caller is not in.
#[derive(Debug, Clone)]
pub struct PrivateChatRemoval {
    pub conversation_id: String,
    /// `"dm"` or `"group"`.
    pub conversation_kind: &'static str,
    pub uploader_id: Option<i64>,
}

fn unavailable(message: &str) -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": message }))).into_response()
}

async fn dm_name(state: &AppState, channel_id: &str) -> String {
    let Ok(members) = state.wdb.list_channel_members(channel_id).await else {
        return "a direct message".into();
    };
    let mut names = Vec::new();
    for member in members.iter().take(2) {
        match state.wdb.get_user(member.user_id).await {
            Ok(Some(user)) => names.push(user.username),
            _ => return "a direct message".into(),
        }
    }
    match names.as_slice() {
        [a, b] => format!("DM between {a} and {b}"),
        _ => "a direct message".into(),
    }
}

/// Decide whether removing `meta`'s file needs the owner's confirm of a
/// private chat. Ok(None): no private chat stands in the way. Ok(Some): the
/// caller confirmed this exact chat. Err: a 409 naming the chat, or a 503 when
/// the room cannot be checked. The caller must already be the owner.
pub async fn owner_private_chat_gate(
    state: &AppState,
    caller: i64,
    meta: Option<&UploadMeta>,
    confirm: Option<&str>,
) -> Result<Option<PrivateChatRemoval>, Response> {
    let Some(meta) = meta else { return Ok(None) };
    let Some(channel_id) = meta.channel_id.as_deref() else { return Ok(None) };
    if meta.uploader_id == Some(caller) {
        return Ok(None);
    }
    let (kind, name) = match state.wdb.get_channel(channel_id).await {
        Err(_) => return Err(unavailable("The file's room could not be checked")),
        Ok(Some(channel)) => {
            if !crate::channel_access::is_conversation(channel.channel_kind) {
                return Ok(None);
            }
            match crate::channel_access::is_member(state, caller, channel_id).await {
                Err(_) => return Err(unavailable("The file's room could not be checked")),
                Ok(true) => return Ok(None),
                Ok(false) => {}
            }
            if channel.channel_kind == ChannelKind::GroupDm {
                ("group", channel.name.clone())
            } else {
                ("dm", dm_name(state, channel_id).await)
            }
        }
        Ok(None) if channel_id.starts_with("dm-") => ("dm", "a deleted private chat".to_string()),
        Ok(None) if channel_id.starts_with("group-") => {
            ("group", "a deleted private chat".to_string())
        }
        Ok(None) => return Ok(None),
    };
    if confirm == Some(channel_id) {
        return Ok(Some(PrivateChatRemoval {
            conversation_id: channel_id.to_string(),
            conversation_kind: kind,
            uploader_id: meta.uploader_id,
        }));
    }
    Err((
        StatusCode::CONFLICT,
        Json(json!({
            "error": format!(
                "This file is stored in {name}, a private chat you are not in. Confirm with that chat's id to remove it."
            ),
            "code": "confirm_private_chat_removal",
            "conversationId": channel_id,
            "conversationName": name,
        })),
    )
        .into_response())
}

/// Append one line for a confirmed removal attempt, synced to disk, before the
/// removal runs. No chat name is written.
pub fn append_removal_log(
    data_dir: &str,
    actor: i64,
    action: &'static str,
    filename: &str,
    removal: &PrivateChatRemoval,
) -> io::Result<()> {
    let at_micros = chrono::Utc::now().timestamp_micros();
    let line = json!({
        "atMicros": at_micros,
        "actorUserId": actor,
        "action": action,
        "filename": filename,
        "conversationId": removal.conversation_id,
        "conversationKind": removal.conversation_kind,
        "uploaderId": removal.uploader_id,
    });
    let mut bytes = serde_json::to_vec(&line)?;
    bytes.push(b'\n');
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(Path::new(data_dir).join(LOG_FILE))?;
    file.write_all(&bytes)?;
    file.sync_data()?;
    tracing::warn!(
        actor,
        action,
        file = %filename,
        conversation = %removal.conversation_id,
        kind = removal.conversation_kind,
        "owner removing a file stored in a private chat they are not in"
    );
    Ok(())
}
