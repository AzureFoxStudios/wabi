//! Gallery tools for Wabi-hosted AI connections. A file comes through `ai_files` first.
use super::{ai_connect::Member, ai_files, albums, upload};
use crate::{auth_extractor::AuthUser, channel_access, error::{AppError, Result}, state::AppState};
use serde_json::Value;
use std::sync::Arc;
use wabidb::domain::ChannelKind;

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/gallery-tools.json");

/// The endings the Gallery page shows as something: the lists of `galleryFilter.ts` and
/// `shaders/shaderFile.ts`, which a test compares. Anything else would be a card that opens nothing.
const SHOWN: [&str; 29] = [
    "avif", "bmp", "gif", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp",
    "avi", "m4v", "mkv", "mov", "mp4", "ogv", "webm",
    "pdf", "md", "txt",
    "glb", "gltf", "obj", "stl",
    "glsl", "frag", "fs", "gdshader", "tres",
];
const NOT_SHOWN: &str = "A Gallery shows pictures, videos, 3D models (glb, gltf, obj, stl), shaders (gdshader, tres, glsl, frag, fs), PDF, Markdown and text files. Send this one with a chat message instead, in its files";

pub(super) fn handles(name: &str) -> bool {
    matches!(name, "list_gallery" | "publish_gallery_file")
}

fn is_shown(file_name: &str) -> bool {
    file_name.rsplit_once('.').is_some_and(|(_, ending)| SHOWN.contains(&ending.to_ascii_lowercase().as_str()))
}

pub(super) async fn call(
    state: Arc<AppState>,
    bot: AuthUser,
    member: Member,
    channel: String,
    name: &str,
    args: Value,
) -> Result<Value> {
    let listing = name == "list_gallery";
    let ids = [args["uploadId"].as_str().unwrap_or_default().to_owned()];
    if !listing {
        upload::seal_prepared(&state, &bot, member.id, &ids).await?;
    }
    let membership = state.membership_gate.clone().read_owned().await;
    member.require_allowed(&state).await?;
    // Every check of a member's own AI asks for its keeper too, without telling the
    // AI what is the matter with them.
    if member.keeps.is_none() {
        if listing {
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
    if listing {
        let _credential = bot.admit_current(&state).await?;
        return albums::list_for_gallery(
            &state, &room, args["albumId"].as_str(),
            args["offset"].as_u64().unwrap_or(0) as usize,
            args["limit"].as_u64().unwrap_or(25) as usize,
        ).await;
    }
    // Before the key, as in `bots::store_bot_post`: whoever waits for a file never holds one.
    let held = upload::hold_prepared(&state, &bot, member.id, &channel, &ids).await?;
    // The sign-in may have ended while this waited for the file.
    member.require_allowed(&state).await?;
    if !held.names().all(is_shown) {
        return Err(AppError::BadRequest(NOT_SHOWN.into()));
    }
    let credential = bot.admit_current(&state).await?;
    let operation_state = state.clone();
    credential.run(&state, async move {
        let _membership = membership;
        let file = held.records().into_iter().next().ok_or_else(|| AppError::Internal("a held file is missing".into()))?;
        let item = albums::publish_gallery_file(
            &operation_state, &bot, &channel, &held,
            albums::AddItemPayload {
                attachment_mime: Some(ai_files::mime_of(&file.file_name)),
                attachment_url: file.file_url,
                attachment_name: file.file_name,
                attachment_size: Some(file.file_size as i64),
                message_id: None,
                caption: args["caption"].as_str().map(str::to_owned),
                spoiler: args["spoiler"].as_bool().unwrap_or(false),
            },
        ).await?;
        held.forget(&operation_state).await;
        Ok(item)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gallery_takes_from_an_ai_what_its_page_shows() {
        // Written out in full: a check of ours looks for these paths, so that a change there starts this test.
        let page = ["../../../frontend/src/lib/galleryFilter.ts", "../../../frontend/src/lib/shaders/shaderFile.ts"]
            .map(|file| std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(file)));
        // A container build copies only the server's own folders.
        let [Ok(page), Ok(shaders)] = page else { return };
        let page = page + &shaders;
        let mut shown: Vec<&str> = page.split("new Set([").skip(1)
            .flat_map(|list| list.split("])").next().unwrap().split(',').map(|one| one.trim().trim_matches('\'')))
            .collect();
        let mut ours = SHOWN.to_vec();
        shown.sort_unstable();
        ours.sort_unstable();
        assert_eq!(ours, shown);
        // The page believes the media type before the ending.
        for name in ["a.pdf", "a.md", "a.txt", "a.glb", "a.gltf", "a.obj", "A.STL", "a.gdshader", "a.tres", "a.glsl", "a.frag", "a.fs"] {
            let mime = ai_files::mime_of(name);
            assert!(is_shown(name) && !mime.starts_with("image/") && !mime.starts_with("video/"), "{name}: {mime}");
        }
        for name in ["a.zip", "a.html", "glb", "a.glb.exe", "a."] {
            assert!(!is_shown(name), "{name}");
        }
    }
}
