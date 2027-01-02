//! Files from an AI over a Wabi-hosted connection: any kind, and as large as a person's.
//!
//! `prepare_file` begins an upload that belongs to no room yet. Its bytes go to the resumable
//! upload endpoint, or come along as text. Then one tool uses it, once: a chat message (its
//! `files`), a Gallery (`ai_gallery`), or `finish_file`, which gives the address that a wiki page, a
//! forum post or a review names. That tool asks the rules of its room, so nobody puts a file where
//! they could not write.
use super::{ai_connect::Member, upload};
use crate::{auth_extractor::AuthUser, channel_access, error::{AppError, Result}, state::AppState};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) const PREPARE: &str = "prepare_file";
const FINISH: &str = "finish_file";

/// What the app takes from a person (`MAX_UPLOAD_FILE_BYTES` in `ChatComposer.svelte`).
const MAX_BYTES: u64 = 1024 * 1024 * 1024;

pub(super) fn prepare_tool() -> Value {
    serde_json::from_str(include_str!("../../assets/ai_connect/prepare-file.json")).expect("bundled file tool")
}

pub(super) fn finish_tool() -> Value {
    serde_json::from_str(include_str!("../../assets/ai_connect/finish-file.json")).expect("bundled file tool")
}

pub(super) fn handles(name: &str) -> bool {
    name == FINISH
}

/// The argument for files of a chat message. In one place, because three tools have it.
pub(super) fn with_files(tool: &mut Value) {
    if matches!(tool["name"].as_str(), Some("reply_in_chat" | "post_in_chat" | "message_my_person")) {
        tool["inputSchema"]["properties"]["files"] = json!({
            "type": "array", "maxItems": upload::MAX_MESSAGE_FILES,
            "items": {"type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[a-zA-Z0-9_-]+$"},
            "description": "Files to send with the message, in the order to show them: the uploadId of each, from prepare_file.",
        });
    }
}

/// The uploadIds in such an argument.
pub(super) fn named(args: &Value) -> Vec<String> {
    args["files"].as_array().into_iter().flatten().filter_map(|id| Some(id.as_str()?.to_owned())).collect()
}

/// A program keeps the list of tools it once read, some of them for weeks. So the names from before
/// 3 January 2027, when an AI could only send pictures, still work with what they took.
pub(super) fn as_now<'a>(name: &'a str, args: &mut Value) -> &'a str {
    let Some(given) = args.as_object_mut() else { return name };
    match name {
        "prepare_gallery_image" | "prepare_chat_picture" => {
            given.remove("roomId");
            let kind = given.remove("mimeType");
            let ending = match kind.as_ref().and_then(Value::as_str) {
                Some("image/png") => ".png",
                Some("image/jpeg") => ".jpg",
                Some("image/gif") => ".gif",
                Some("image/webp") => ".webp",
                _ => "",
            };
            // The kind was what counted then: a JPEG could be called photo.png, or just photo.
            if let Some(Value::String(name)) = given.get_mut("fileName") {
                if kind.is_some_and(|kind| kind != mime_of(name).as_str()) {
                    name.push_str(ending);
                }
            }
            PREPARE
        }
        "publish_gallery_image" => {
            given.remove("uploadToken");
            "publish_gallery_file"
        }
        "post_in_chat" => {
            if let Some(pictures) = given.remove("pictures") {
                let files = pictures.as_array().map(|all| all.iter().map(|one| one["uploadId"].clone()).collect());
                given.insert("files".into(), files.unwrap_or(pictures));
            }
            name
        }
        _ => name,
    }
}

fn file_name(args: &Value) -> Result<String> {
    let name = args["fileName"].as_str().unwrap_or_default().trim();
    if name.is_empty() || name.contains(['/', '\\']) || name.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Give the name of the file without a folder".into()));
    }
    // Without it nobody can open the file, and no page shows it as what it is.
    if std::path::Path::new(name).extension().is_none_or(|ending| ending.is_empty()) {
        return Err(AppError::BadRequest("Give the name with its ending, such as snow-globe.glb".into()));
    }
    Ok(name.into())
}

/// The media type a browser would name for it.
pub(super) fn mime_of(file_name: &str) -> String {
    mime_guess::from_path(file_name).first_or_octet_stream().essence_str().into()
}

/// Step 1. Takes no room: see `upload::hold_prepared`, which every step 2 comes through.
pub(super) async fn prepare(state: Arc<AppState>, bot: AuthUser, member: Member, args: &Value, origin: &str) -> Result<Value> {
    let file_name = file_name(args)?;
    let text = args["text"].as_str().map(|text| axum::body::Bytes::copy_from_slice(text.as_bytes()));
    let file_size = match (args["fileSize"].as_u64(), &text) {
        (Some(size), None) => size,
        (None, Some(text)) => text.len() as u64,
        _ => return Err(AppError::BadRequest("Give either fileSize, for bytes that you then send, or text with the whole content of a text file".into())),
    };
    if file_size > MAX_BYTES {
        return Err(AppError::BadRequest("A file can have at most 1 GB (1,073,741,824 bytes)".into()));
    }
    let request = upload::InitUploadRequest {
        upload_id: None, mime_type: mime_of(&file_name), file_name, file_size, channel_id: String::new(), for_album: false,
    };
    member.require_allowed(&state).await?;
    let credential = bot.admit_current(&state).await?;
    let operation_state = state.clone();
    let prepared = credential.run(&state, async move {
        upload::start_upload(&operation_state, &bot, request, Some(member.id)).await
    }).await?;
    match text {
        Some(text) => upload::fill_prepared(&state, &prepared, text).await,
        None => receipt(prepared, file_size, origin),
    }
}

/// A command for a Unix shell that sends the file FILE in parts. It ends with an error when one does
/// not arrive, or when the file is not as long as it was said to be, and leaves the shell it runs in
/// as it is.
fn in_parts(put: &str, url: &str, size: u64, part: u64) -> String {
    // `tail` begins to count at 1. It stops with an error when `head` has enough, which some shells
    // are set to take for a failure of the whole line.
    format!("(f=FILE; at=0; [ $(wc -c < \"$f\") -eq {size} ] || {{ echo \"$f does not have the {size} bytes that were announced\" >&2; exit 1; }}; while [ $at -lt {size} ]; do (tail -c +$((at+1)) \"$f\" || :) | head -c {part} | {put} @- \"{url}$at\" || exit 1; at=$((at+{part})); done)")
}

/// What the AI needs to send the bytes itself.
fn receipt(prepared: upload::InitUploadResponse, size: u64, origin: &str) -> Result<Value> {
    let mut receipt = serde_json::to_value(prepared).map_err(|error| AppError::Internal(error.to_string()))?;
    let text = |key: &str| receipt[key].as_str().unwrap_or_default().to_owned();
    let (id, token) = (text("uploadId"), text("uploadToken"));
    let url = format!("{origin}/api/upload/resumable/chunk?uploadId={id}&offset=");
    let part = upload::MAX_RESUMABLE_CHUNK_BYTES as u64;
    // A fast line meets the limit of requests a second (429). curl waits then and tries again.
    let put = format!("curl -sS --fail-with-body --retry 5 -X PUT -H 'x-upload-token: {token}' -H 'content-type: application/octet-stream' --data-binary");
    receipt["send"] = json!(if size <= part {
        format!("{put} @FILE '{url}0'")
    } else {
        in_parts(&put, &url, size, part)
    });
    if size > part {
        receipt["ifItStops"] = json!("Run it again, beginning with at= the last uploadedBytes you were told. If more than that has arrived, the answer says so: go on from there.");
    }
    receipt["chunkUrl"] = json!(url);
    receipt["chunkBytes"] = json!(part);
    Ok(receipt)
}

/// Step 2 for what names a file by its address.
pub(super) async fn finish(state: Arc<AppState>, bot: AuthUser, member: Member, channel: String, args: &Value) -> Result<Value> {
    let ids = [args["uploadId"].as_str().unwrap_or_default().to_owned()];
    upload::seal_prepared(&state, &bot, member.id, &ids).await?;
    let membership = state.membership_gate.clone().read_owned().await;
    member.require_allowed(&state).await?;
    // Every check of a member's own AI asks for its keeper too.
    if member.keeps.is_none() {
        channel_access::require_participation(&state, member.id, &channel).await?;
    }
    // Before the key, as in `bots::store_bot_post`: whoever waits for a file never holds one.
    let held = upload::hold_prepared(&state, &bot, member.id, &channel, &ids).await?;
    // The sign-in may have ended while this waited for the file.
    member.require_allowed(&state).await?;
    let credential = bot.admit_current(&state).await?;
    let operation_state = state.clone();
    credential.run(&state, async move {
        let _membership = membership;
        let file = held.records().into_iter().next().ok_or_else(|| AppError::Internal("a held file is missing".into()))?;
        upload::admit_upload(&operation_state, &bot, &channel, false, &file.file_name, &mime_of(&file.file_name)).await?;
        crate::bot_surface_limits::admit_write(&operation_state, &bot, &channel).await?;
        held.finish(&operation_state).await?;
        held.forget(&operation_state).await;
        // A name ends at the first bracket in such a line.
        let label = file.file_name.replace(['[', ']'], " ");
        let shown = if mime_of(&file.file_name).starts_with("image/") { "!" } else { "" };
        Ok(json!({
            "fileUrl": file.file_url, "fileName": file.file_name, "fileSize": file.file_size,
            "markdown": format!("{shown}[{}]({})", label.trim(), file.file_url),
        }))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_picture_tool_goes_by_the_kind_and_not_by_the_name() {
        for (name, kind, now) in [
            ("photo.png", "image/png", "photo.png"), ("photo.jpeg", "image/jpeg", "photo.jpeg"), ("photo", "image/webp", "photo.webp"),
            ("photo.png", "image/jpeg", "photo.png.jpg"), ("Screenshot 1.2", "image/png", "Screenshot 1.2.png"), ("notes.txt", "text/plain", "notes.txt"),
        ] {
            let mut args = json!({"roomId": "ch_1", "fileName": name, "fileSize": 9, "mimeType": kind});
            assert_eq!(as_now("prepare_gallery_image", &mut args), PREPARE);
            assert_eq!(args, json!({"fileName": now, "fileSize": 9}), "{name} {kind}");
        }
    }

    /// As an AI's shell runs it, also one that stops at the first thing that goes wrong.
    #[cfg(unix)]
    #[test]
    fn a_large_file_goes_in_parts_from_any_shell() {
        let bytes: Vec<u8> = (0..300_000_u32).map(|at| (at % 251) as u8).collect();
        for (set, broken) in [("", 0), ("set -eo pipefail; ", 0), ("", 2), ("set -eo pipefail; ", 2)] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("snow globe.glb"), &bytes).unwrap();
            // Takes what it is given, writes down where it should go, and does not always succeed.
            let curl = format!("curl() {{ cat >> arrived; echo \"${{@: -1}}\" >> asked; [ $(wc -l < asked) -ne {broken} ]; }}; ");
            let send = in_parts("curl --data-binary", "https://wabi.example/?offset=", bytes.len() as u64, 100_000).replace("FILE", "'snow globe.glb'");
            let run = std::process::Command::new("bash").current_dir(dir.path()).args(["-c", &format!("{set}{curl}{send}; echo \"ended with $?\"")]).output().unwrap();
            let said = String::from_utf8_lossy(&run.stdout).into_owned();
            let (arrived, asked) = (std::fs::read(dir.path().join("arrived")).unwrap(), std::fs::read_to_string(dir.path().join("asked")).unwrap());
            let parts = if broken == 0 { 3 } else { broken };
            assert_eq!(asked.lines().collect::<Vec<_>>(), (0..parts).map(|at| format!("https://wabi.example/?offset={}", at * 100_000)).collect::<Vec<_>>(), "{set}");
            assert!(arrived == bytes[..parts * 100_000], "{set}: {} bytes", arrived.len());
            // `set -e` ends a shell at the first error, so there it says nothing any more.
            match (broken, set) {
                (0, _) => assert!(run.status.success() && said == "ended with 0\n", "{said}"),
                (_, "") => assert_eq!(said, "ended with 1\n"),
                _ => assert!(!run.status.success() && said.is_empty(), "{said}"),
            }
        }
        // Another file, or one that is still being written: it says so before anything is sent.
        for (size, name) in [(300_001, "'snow globe.glb'"), (299_999, "'snow globe.glb'"), (300_000, "'no such file'")] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("snow globe.glb"), &bytes).unwrap();
            let send = in_parts("touch asked; cat", "https://wabi.example/?offset=", size, 100_000).replace("FILE", name);
            let run = std::process::Command::new("bash").current_dir(dir.path()).args(["-c", &send]).output().unwrap();
            let said = String::from_utf8_lossy(&run.stderr).into_owned();
            assert!(!run.status.success() && said.contains(&format!("does not have the {size} bytes")), "{said}");
            assert!(!dir.path().join("asked").exists());
        }
    }
}
