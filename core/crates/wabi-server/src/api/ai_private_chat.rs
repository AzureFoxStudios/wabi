//! The one private chat an AI connected to the whole server has: with the member
//! whose sign-in it works with. The AI may write there first, which is how it
//! pings that person, and needs no @-mention.
//!
//! Which chat it is follows from the connection's bot and the member of the
//! session alone. No tool takes a person or a chat, so an AI that is talked into
//! something can bother nobody else, and reads no other private chat.
//!
//! The server has to read this chat, so it is not end-to-end encrypted; the Allow
//! page says so. An existing chat keeps the mode it has. Deleting the chat stops
//! the AI: it does not make it again, only the member does. It also erases what
//! was in it, at once: an AI is not a person with a copy to keep
//! (`crate::conversation_erase`).

use super::{ai_connect::{bot_works, Member}, ai_files, bots, e2ee, messages, upload};
use crate::{
    ai_connections::Reach,
    auth_extractor::AuthUser,
    channel_access,
    error::{AppError, Result},
    state::AppState,
};
use axum::{extract::{Path, State}, Json};
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::engine::wabi_store::WabiStore;

/// Messages of the AI in an hour since the member last wrote. An answer starts
/// the count again, so a conversation is free and a loop is short.
const UNANSWERED: usize = 6;
const HOUR_MICROS: i64 = 60 * 60 * 1_000_000;

const CLOSED: &str = "This person deleted their private chat with you, so please do not write to them there. They can open it again in Wabi by messaging you.";
const ENCRYPTED: &str = "Your private chat with this person is set to be encrypted, so Wabi cannot pass it on to you. They can open it in Wabi and choose to send server-readable.";
const ENOUGH: &str = "You have written several messages here without an answer. Please wait until this person writes, or an hour has passed.";

/// The id of the private chat of two accounts, as `on_create_dm` makes it.
pub(crate) fn chat_id(one: i64, other: i64) -> String {
    let mut ids = [format!("user-{one}"), format!("user-{other}")];
    ids.sort();
    format!("dm-{}", ids.join("-"))
}

/// True when `member` signed an AI in that works as `bot` on the whole server, or
/// the AI they keep,
/// and that sign-in still holds.
pub(crate) async fn is_own_ai(state: &AppState, member: i64, bot: i64) -> bool {
    let mut all = state.ai_connections.reaching(&Reach::WholeServer).await;
    all.extend(state.ai_connections.reaching(&Reach::OwnAi).await);
    for (connection, sessions) in all {
        if connection.bot_user_id as i64 != bot || !matches!(bot_works(state, &connection).await, Ok(true)) {
            continue;
        }
        for session in sessions.iter().filter(|session| session.user_id == member) {
            if Member::of(&connection, session).is_allowed(state).await {
                return true;
            }
        }
    }
    false
}

/// Whether the chat is there. One that `member` deleted is not, also in the
/// moment before it is erased.
async fn exists(state: &AppState, member: i64, chat: &str) -> Result<bool> {
    Ok(match state.wdb.get_channel(chat).await? {
        Some(channel) => !crate::channel_access::dm_deleted_by(state, member, &channel)?,
        None => false,
    })
}

/// Make the chat if there never was one.
async fn open(state: &Arc<AppState>, bot: &AuthUser, member: Member, chat: &str) -> Result<()> {
    // Two first messages at once make one chat.
    static MAKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _making = MAKING.lock().await;
    if exists(state, member.id, chat).await? {
        return Ok(());
    }
    if e2ee::room_was_known(state, chat)? {
        return Err(AppError::BadRequest(CLOSED.into()));
    }
    // A chat from before modes were kept may have been deleted and left messages.
    crate::api::retention_policy::sweep(state, Some(chat), chrono::Utc::now().timestamp_micros(), &mut Default::default()).await
        .map_err(|error| AppError::Internal(format!("private chat retention: {error}")))?;
    // Asked after every wait, so that a call refused later leaves no empty chat.
    member.require_allowed(state).await?;
    drop(bot.admit_current(state).await?);
    let marked = e2ee::mark_new_room_readable(state, chat, member.id).await?;
    let mut people = vec![format!("user-{}", member.id), format!("user-{}", bot.user_id)];
    people.sort();
    let name = format!("DM with {}", bot.username);
    if let Err(error) = state.wdb.create_dm_channel(chat, &name, Some(&people), bot.user_id).await {
        // The member may have opened it in the app at the same moment.
        if exists(state, member.id, chat).await? {
            return Ok(());
        }
        // Otherwise the next try would take it for a chat the member deleted.
        if marked {
            e2ee::forget_new_room(state, chat).await?;
        }
        return Err(error.into());
    }
    if let Some(io) = state.socket_io() {
        // The shape of `on_create_dm`, for the member's devices only.
        let other = json!({"id": format!("user-{}", bot.user_id), "username": bot.username, "color": "#98D8C8", "status": "offline"});
        let mut channel = json!({
            "id": chat, "name": name, "type": "dm", "createdAt": chrono::Utc::now().timestamp_millis(),
            "members": people, "otherUser": other, "minRole": "member",
        });
        super::channels::tell_retention(state, &mut channel).await;
        let _ = io.to(format!("user-{}", member.id)).emit("dm-channel-added", &json!({"channelId": chat, "channel": channel, "otherUser": other})).await;
    }
    Ok(())
}

/// `args` are those of `message_my_person`.
pub(super) async fn write(state: Arc<AppState>, bot: AuthUser, member: Member, args: &Value) -> Result<Value> {
    let chat = chat_id(member.id, bot.user_id);
    // What takes long about large files, before the lock below. What is wrong with one is told
    // after the questions about the chat.
    let sealed = upload::seal_prepared(&state, &bot, member.id, &ai_files::named(args)).await;
    // As a task of its own, like the post: a request that runs out of time in between must
    // not leave a mode without its chat. That looks as if the member had deleted the chat.
    let opening = {
        let (state, bot, chat) = (state.clone(), bot.clone(), chat.clone());
        async move { open(&state, &bot, member, &chat).await }
    };
    state.instance_operations.spawn(opening).await
        .map_err(|error| AppError::Internal(format!("opening the private chat failed: {error}")))??;
    if e2ee::room_blocks_server_content(&state, &chat)? {
        return Err(AppError::BadRequest(ENCRYPTED.into()));
    }
    sealed?;
    let post = bots::BotSendMessageRequest::from_an_ai(chat.clone(), args, None);
    // In a task of its own: an AI that hangs up meanwhile has written all the same, and it counts.
    tokio::spawn(async move {
        // One after another in a chat, so that messages sent together are counted.
        static WRITING: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
        let _writing = channel_access::gate_of(&WRITING, &chat).lock().await;
        let since = chrono::Utc::now().timestamp_micros() - HOUR_MICROS;
        let latest = state.wdb.latest_messages(&chat, 50, |message| (message.author_user_id as i64, message.created_at_micros)).await?;
        let answered = latest.iter().filter(|(author, _)| *author == member.id).map(|(_, at)| *at).max().unwrap_or(0);
        let unanswered = latest.iter()
            .filter(|(author, at)| *author == bot.user_id && *at > since.max(answered))
            .count();
        let unanswered = unanswered.max(state.ai_connections.written_since(bot.user_id, member.id, since.max(answered)));
        if unanswered >= UNANSWERED {
            return Err(AppError::BadRequest(ENOUGH.into()));
        }
        let own = bot.user_id;
        let Json(sent) = bots::post_as_bot(state.clone(), bot, post, Some(member)).await?;
        state.ai_connections.note_written(own, member.id, chrono::Utc::now().timestamp_micros());
        Ok(json!({"messageId": sent.message_id}))
    })
    .await
    .map_err(|error| AppError::Internal(format!("private message task failed: {error}")))?
}

/// The latest hundred messages, newest first; `None` while there is no chat.
pub(super) async fn read(state: Arc<AppState>, bot: AuthUser, member: Member) -> Result<Option<Vec<Value>>> {
    let chat = chat_id(member.id, bot.user_id);
    if !exists(&state, member.id, &chat).await? {
        return Ok(None);
    }
    let Json(found) = messages::get_messages(State(state), bot, Path(chat), Default::default()).await?;
    let mut found = serde_json::to_value(found).map_err(|error| AppError::Internal(error.to_string()))?;
    let mut rows = found["messages"].as_array_mut().map(std::mem::take).unwrap_or_default();
    rows.reverse();
    Ok(Some(rows))
}
