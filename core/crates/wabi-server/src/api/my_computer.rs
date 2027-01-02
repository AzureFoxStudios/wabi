//! A member reads the T3 Code chats of their own computer, in their DMs. What is kept, and
//! for how long, stands in `crate::computer_chats`; the computer brings it with its report
//! (`super::ai_dispatch::sync`).
//!
//! - GET  /api/my-computer        whether this member has one, and its name
//! - POST /api/my-computer/look   {list?, chat?}: the names and one text, only what is new
//! - POST /api/my-computer/close  {key}: that text is dropped
//! - POST /api/my-computer/say    {key, own, text, answer?}: words for that chat, or an answer to its question, which the computer sends on
//!
//! For the member themself and nobody else: no AI, not the owner. That holds for `say` above
//! all: a chat takes these words for the member's own.

use super::member_ai::{require_member, unreadable};
use crate::{
    auth_extractor::AuthUser,
    computer_chats::{Answer, Has, Opened, LOOKING_SECONDS, MAX_SAID},
    error::{AppError, Result},
    member_ai::ComputerPlace,
    state::AppState,
};
use axum::{extract::State, routing::{get, post}, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::engine::wabi_store::WabiStore;

/// Says that there is news. The page then asks for it, with what it has already.
const EVENT: &str = "my-computer";

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/", get(mine)).route("/look", post(look)).route("/close", post(close)).route("/say", post(say))
}

/// The account of the member's computer, if they have one, and whether it may report now.
async fn place(state: &AppState, member: i64) -> Result<Option<(u64, bool)>> {
    let (is_owner, off) = (state.is_owner(member).await, state.bot_registry.switched_off_now());
    let ComputerPlace::Has(bot) = state.member_ais.computer_place(member as u64, is_owner, &off).map_err(|_| unreadable())? else { return Ok(None) };
    Ok(Some((bot, state.member_ais.computer_may_report(member as u64, is_owner, &off).map_err(|_| unreadable())?)))
}

async fn mine(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let name = match place(&state, auth.user_id).await? {
        Some((bot, _)) => state.wdb.get_user(bot).await?.map(|user| user.username),
        None => None,
    };
    Ok(Json(json!({"computer": name})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Look {
    #[serde(default)]
    list: Has,
    #[serde(default)]
    chat: Option<Opened>,
}

async fn look(State(state): State<Arc<AppState>>, auth: AuthUser, Json(asked): Json<Look>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    // Held to the end: a sign-out or a ban saved before this line is seen.
    let _credential = auth.admit_current(&state).await?;
    let now = crate::ai_connections::now();
    let Some((_, may_report)) = place(&state, auth.user_id).await? else {
        state.computer_chats.forget(auth.user_id);
        return Ok(Json(json!({"state": "none"})));
    };
    if !may_report {
        state.computer_chats.pause(auth.user_id, now);
        return Ok(Json(json!({"state": "paused"})));
    }
    if asked.chat.is_some() {
        // A text goes when its time is over, also when nobody calls any more.
        let state = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(LOOKING_SECONDS as u64 + 1)).await;
            state.computer_chats.sweep(crate::ai_connections::now());
        });
    }
    let mut out = state.computer_chats.look(auth.user_id, &asked.list, asked.chat.as_ref(), now);
    out["limits"] = state.ai_dispatch.limits(auth.user_id, now)["providers"].take();
    Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Close {
    key: String,
}

async fn close(State(state): State<Arc<AppState>>, auth: AuthUser, Json(asked): Json<Close>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    state.computer_chats.close(auth.user_id, &asked.key, crate::ai_connections::now());
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Say {
    key: String,
    /// The page's own number for it: sent twice, it is one message.
    own: String,
    text: String,
    /// What it asked, answered. Then Wabi puts the text together itself.
    #[serde(default)]
    answer: Option<Answer>,
}

async fn say(State(state): State<Arc<AppState>>, auth: AuthUser, Json(asked): Json<Say>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    // Held to the end: a sign-out or a ban saved before this line is seen.
    let _credential = auth.admit_current(&state).await?;
    let text = asked.text.trim();
    if text.is_empty() || text.chars().count() > MAX_SAID || asked.own.is_empty() || asked.own.len() > 64 || asked.answer.as_ref().is_some_and(|answer| !answer.fits()) {
        return Err(AppError::BadRequest("Invalid message.".into()));
    }
    // Sent again because the answer got lost: what became of it then counts, not how things stand now.
    if let Some(became) = state.computer_chats.said(auth.user_id, &asked.key, &asked.own, text, asked.answer.as_ref(), crate::ai_connections::now()) {
        return Ok(Json(became));
    }
    if !matches!(place(&state, auth.user_id).await?, Some((_, true))) {
        return Ok(Json(json!({"refused": "away"})));
    }
    let by = state.wdb.get_user(auth.user_id as u64).await?.map(|user| user.username).unwrap_or_default();
    Ok(Json(match state.computer_chats.say(auth.user_id, &by, &asked.key, &asked.own, text, asked.answer, crate::ai_connections::now()) {
        Ok(number) => {
            tell(&state, auth.user_id).await;
            json!({"number": number})
        }
        Err(why) => json!({"refused": why}),
    }))
}

pub(super) async fn tell(state: &AppState, member: i64) {
    if let Some(io) = state.socket_io() {
        let _ = io.to(format!("user-{member}")).emit(EVENT, &json!({})).await;
    }
}
