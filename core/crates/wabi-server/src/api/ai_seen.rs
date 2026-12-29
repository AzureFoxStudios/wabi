//! Shows the people in a room that an AI is reading what one of them just wrote, or that it
//! read it and has nothing to say. Before this, an AI that stayed quiet looked the same as
//! one that was not running.
//!
//! "Reading" follows from the read itself, so no AI has to say it. In a chat it is shown only
//! for a message this AI may answer: an AI that looks in on people who talk among themselves
//! is not announced. The person hears the same in their private chat with an AI.

use super::{ai_connect::Member, bots, forum};
use crate::{
    ai_seen::Seen,
    auth_extractor::AuthUser,
    error::{AppError, Result},
    state::AppState,
};
use axum::{extract::{Path, State}, Extension};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/seen.json");
const EVENT: &str = "ai-seen";
/// As long as a message can be answered in chat.
const LATELY_MILLIS: i64 = 15 * 60 * 1_000;
/// Somebody may have written after the message that called the AI: so many are looked at.
const TRIED: usize = 5;
const WHICH: &str = "Give messageId for a chat message, or threadId and postId for a forum post.";

pub(super) fn handles(name: &str) -> bool {
    name == "nothing_to_add"
}

/// Who hears it: the same devices that hear of a new message, post or private message there.
enum Place<'a> {
    Chat,
    Thread(&'a str),
    Private(Member),
}

async fn tell(state: &AppState, bot: &AuthUser, channel: &str, place: Place<'_>, message: &str, seen: Seen) {
    if !state.ai_seen.first(bot.user_id, message, seen) {
        return;
    }
    let thread = if let Place::Thread(thread) = place { Some(thread) } else { None };
    let word = json!({"channelId": channel, "threadId": thread, "messageId": message, "userId": bot.user_id, "username": bot.username, "seen": seen.name()});
    let room = match place {
        // An open forum page has not joined its room.
        Place::Thread(_) => return crate::socketio::tell_readers(state, channel, EVENT, &word).await,
        Place::Chat => channel.to_owned(),
        Place::Private(member) => format!("user-{}", member.id),
    };
    if let Some(io) = state.socket_io() {
        let _ = io.to(room).emit(EVENT, &word).await;
    }
}

/// Chat gives an account as text, a forum as a number.
fn account(id: &Value) -> i64 {
    id.as_i64().or_else(|| id.as_str()?.parse().ok()).unwrap_or(0)
}

/// (id, author, is an AI, time in milliseconds)
type Row = (String, i64, bool, i64);

/// What people wrote lately and after the last words of this AI, newest first.
fn waiting(rows: &[Row], bot: i64, now: i64) -> Vec<&str> {
    let answered = rows.iter().filter(|row| row.1 == bot).map(|row| row.3).max().unwrap_or(0);
    let mut new: Vec<&Row> = rows.iter().filter(|row| !row.2 && row.1 != bot && row.3 > answered && now - row.3 <= LATELY_MILLIS).collect();
    new.sort_by_key(|row| std::cmp::Reverse(row.3));
    new.into_iter().take(TRIED).map(|row| row.0.as_str()).collect()
}

/// What a forum post by the AI is held to. One that is set to read only there has no answer to wait for.
async fn may_post(state: &AppState, bot: &AuthUser, member: Member, channel: &str) -> Result<()> {
    // The check of a member's own AI asks for its keeper too.
    if member.keeps.is_none() {
        crate::channel_access::require_chat_participation(state, member.id, channel).await?;
    }
    crate::channel_access::require_chat_participation(state, bot.user_id, channel).await?;
    Ok(())
}

/// After `read_chat` or `read_thread` gave `out` to the AI.
pub(super) async fn reading(state: Arc<AppState>, bot: AuthUser, member: Member, channel: String, out: Value) {
    let thread = out["threadId"].as_str();
    let id = |row: &Value, key: &str| row[key].as_str().unwrap_or("").to_owned();
    let mut rows = vec![];
    for row in out["items"].as_array().into_iter().flatten() {
        let author = account(&row["authorUserId"]);
        rows.push(if thread.is_some() {
            (id(row, "postId"), author, state.bot_registry.is_bot(author as u64).await, row["createdAtMicros"].as_i64().unwrap_or(0) / 1_000)
        } else {
            (id(row, "messageId"), author, row["authorIsAi"] == true, row["sentAtMillis"].as_i64().unwrap_or(0))
        });
    }
    let now = chrono::Utc::now().timestamp_millis();
    for message in waiting(&rows, bot.user_id, now) {
        if state.ai_seen.known(bot.user_id, message).is_some() {
            return;
        }
        if thread.is_some() {
            if may_post(&state, &bot, member, &channel).await.is_err() {
                return;
            }
        } else {
            if state.ai_seen.refused(bot.user_id, message, now) {
                continue;
            }
            match bots::may_answer_now(&state, &bot, &channel, message, Some(member)).await {
                Ok(None) => {}
                Ok(Some(_)) => {
                    state.ai_seen.refuse(bot.user_id, message, now);
                    continue;
                }
                // It could not be asked. The next look asks again.
                Err(_) => return,
            }
        }
        return tell(&state, &bot, &channel, thread.map_or(Place::Chat, Place::Thread), message, Seen::Reading).await;
    }
}

/// After `read_my_private_chat` gave `out` to the AI. Everything there is meant for it.
pub(super) async fn reading_private(state: Arc<AppState>, bot: AuthUser, member: Member, channel: String, out: Value) {
    let rows: Vec<Row> = out["items"].as_array().into_iter().flatten()
        .map(|row| (row["messageId"].as_str().unwrap_or("").to_owned(), if row["fromYou"] == true { bot.user_id } else { 0 }, false, row["sentAtMillis"].as_i64().unwrap_or(0)))
        .collect();
    if let Some(message) = waiting(&rows, bot.user_id, chrono::Utc::now().timestamp_millis()).first() {
        tell(&state, &bot, &channel, Place::Private(member), message, Seen::Reading).await;
    }
}

pub(super) async fn nothing(state: Arc<AppState>, bot: AuthUser, member: Member, channel: String, args: Value) -> Result<Value> {
    let text = |key: &str| args[key].as_str();
    match (text("messageId"), text("threadId"), text("postId")) {
        (Some(message), None, None) => {
            // The same door as for an answer, so it says nothing about a message that is not for it.
            if let Some(why) = bots::may_answer(&state, &bot, &channel, message, Some(member)).await? {
                return Err(AppError::BadRequest(why));
            }
            tell(&state, &bot, &channel, Place::Chat, message, Seen::Nothing).await;
        }
        (None, Some(thread), Some(post)) => {
            let found = {
                let _membership = super::ai_tools::room_reader(&state, &bot, &channel).await?;
                forum::list_posts(State(state.clone()), Extension(bot.clone()), Path((channel.clone(), thread.into()))).await?.0
            };
            let author = found["posts"].as_array().into_iter().flatten().find(|row| row["post_id"] == post).and_then(|row| row["author_user_id"].as_i64());
            match author {
                Some(author) if author != bot.user_id && !state.bot_registry.is_bot(author as u64).await => {}
                _ => return Err(AppError::BadRequest("There is no such post of a person in this thread.".into())),
            }
            member.require_allowed(&state).await?;
            may_post(&state, &bot, member, &channel).await?;
            tell(&state, &bot, &channel, Place::Thread(thread), post, Seen::Nothing).await;
        }
        _ => return Err(AppError::BadRequest(WHICH.into())),
    }
    Ok(json!({"shown": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_is_known_in_both_shapes() {
        assert_eq!([account(&json!("7")), account(&json!(7)), account(&json!(null)), account(&json!("x"))], [7, 7, 0, 0]);
    }

    #[test]
    fn new_messages_of_people_after_the_last_answer_are_waiting() {
        let row = |id: &str, author: i64, ai: bool, at: i64| (id.to_owned(), author, ai, at);
        let now = 100 * 60 * 1_000;
        let person = row("a", 1, false, now - 2_000);
        let none: Vec<&str> = vec![];
        assert_eq!(waiting(&[], 9, now), none);
        assert_eq!(waiting(&[row("before", 1, false, now - 9_000), person.clone()], 9, now), ["a", "before"], "the newest first");
        assert_eq!(waiting(&[person.clone(), row("b", 8, true, now - 1_000)], 9, now), ["a"], "another AI said something");
        assert_eq!(waiting(&[person.clone(), row("c", 9, true, now - 1_000)], 9, now), none, "it answered");
        assert_eq!(waiting(&[person, row("c", 9, true, now - 3_000), row("before", 1, false, now - 9_000)], 9, now), ["a"], "only what came after its answer");
        assert_eq!(waiting(&[row("a", 1, false, now - LATELY_MILLIS - 1)], 9, now), none, "long ago");
        let many: Vec<Row> = (0..20).map(|n| row(&n.to_string(), 1, false, now - n)).collect();
        assert_eq!(waiting(&many, 9, now).len(), TRIED);
    }
}
