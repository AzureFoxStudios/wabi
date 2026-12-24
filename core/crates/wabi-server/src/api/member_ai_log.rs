//! GET /api/bot/member-ai/audit?botUserId=&limit=: the bot log of a member's AI,
//! for its keeper alone, also after it was retired.
//!
//! The log says who did what and where. Its keeper learns nothing from it about a
//! room they cannot open, and never the id of a private chat, whatever the owner
//! chose for their own reading of the log.

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use wabidb::engine::wabi_store::WabiStore;

use super::member_ai::{not_yours, require_member, unreadable};
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AUDIT_READ_MAX,
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

const HIDDEN: &str = "a room you cannot open";
const PRIVATE: &str = "a private chat";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Which {
    bot_user_id: u64,
    limit: Option<usize>,
}

pub(super) async fn audit(State(state): State<Arc<AppState>>, auth: AuthUser, Query(which): Query<Which>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    state.member_ais.refresh();
    let ai = state.member_ais.of(which.bot_user_id).map_err(|_| unreadable())?;
    if ai.is_none_or(|ai| ai.keeper as i64 != auth.user_id) {
        return Err(not_yours());
    }
    let mut entries = state.bot_policy.read_audit(which.bot_user_id, AUDIT_READ_MAX).await
        .map_err(|error| AppError::Internal(format!("bot audit: {error}")))?;
    // Only the keeper and the owner change who may call it, and the owner only closes.
    let wake_set_by_owner = entries.iter().rev().find(|entry| entry["event"] == "wake_settings_changed")
        .is_some_and(|entry| entry["actorUserId"].as_i64() != Some(auth.user_id));
    let entries = entries.split_off(entries.len().saturating_sub(which.limit.unwrap_or(100).max(1)));
    let mut closed = Closed::default();
    for entry in &entries {
        for key in ["replyTo", "messageId"] {
            // An entry can name a message of another room: a refused post keeps what was sent.
            let Some(id) = entry[key].as_str() else { continue };
            // One that is not found is left out like one that is closed, so that the
            // log does not tell which of the two it is.
            let hidden = match state.wdb.get_message_typed(id).await? {
                Some(message) => closed.look(&state, auth.user_id, &message.channel_id).await?,
                None => true,
            };
            if hidden {
                closed.messages.insert(id.to_owned());
            }
        }
        if let Some(room) = entry["channelId"].as_str() {
            closed.look(&state, auth.user_id, room).await?;
        }
    }
    Ok(Json(json!({ "botUserId": which.bot_user_id, "wakeSetByOwner": wake_set_by_owner, "entries": mask(entries, &closed) })))
}

/// What the entries name that their reader may not know.
#[derive(Default)]
struct Closed {
    open: HashSet<String>,
    hidden: HashSet<String>,
    private: HashSet<String>,
    messages: HashSet<String>,
}

impl Closed {
    /// Whether this room is closed to `keeper`; each is asked about once.
    async fn look(&mut self, state: &AppState, keeper: i64, room: &str) -> Result<bool> {
        if self.open.contains(room) {
            return Ok(false);
        }
        if self.hidden.contains(room) || self.private.contains(room) {
            return Ok(true);
        }
        if channel_access::is_private_chat_id(state, room).await? {
            self.private.insert(room.to_owned());
            return Ok(true);
        }
        let open = match channel_access::require_access(state, keeper, room).await {
            // Staff see a room without being in it; their AI is not there either.
            Ok(channel) => !channel_access::reached_only_by_staff_bypass(state, keeper, &channel).await?,
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => false,
            Err(error) => return Err(error),
        };
        if open { &mut self.open } else { &mut self.hidden }.insert(room.to_owned());
        Ok(!open)
    }
}

/// An entry about a closed room keeps only what is listed here, so a field that a
/// later writer adds cannot leak. Who acted there is left out.
fn mask(entries: Vec<Value>, closed: &Closed) -> Vec<Value> {
    // Longest first: one id can be the start of another.
    let mut ids: Vec<(&String, &str)> = closed.private.iter().map(|id| (id, PRIVATE)).chain(closed.hidden.iter().map(|id| (id, HIDDEN)))
        .filter(|(id, _)| !id.is_empty()).collect();
    ids.sort_by_key(|(id, _)| std::cmp::Reverse(id.len()));
    entries.into_iter().filter_map(|entry| {
        let Value::Object(mut entry) = entry else { return None };
        let room = entry.get("channelId").cloned();
        let mark = match &room {
            None => None,
            Some(Value::String(id)) if closed.private.contains(id) => Some("privateChat"),
            Some(Value::String(id)) if closed.open.contains(id) => None,
            Some(_) => Some("hiddenRoom"),
        };
        if let Some(mark) = mark {
            let moved = matches!(entry.get("event").and_then(Value::as_str), Some("channel_granted" | "channel_revoked"));
            let mut kept = Map::new();
            for key in ["atMicros", "botUserId", "event", "reason"] {
                // Why staff took it out of there is about that room.
                if key == "reason" && moved { continue }
                if let Some(value) = entry.remove(key) {
                    kept.insert(key.into(), value);
                }
            }
            kept.insert(mark.into(), json!(true));
            entry = kept;
        }
        for key in ["replyTo", "messageId"] {
            if entry.get(key).and_then(Value::as_str).is_some_and(|id| closed.messages.contains(id)) {
                entry.remove(key);
            }
        }
        if let Some(Value::String(reason)) = entry.get_mut("reason") {
            for (id, words) in &ids {
                *reason = reason.replace(id.as_str(), words);
            }
        }
        Some(Value::Object(entry))
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_of_a_closed_room_keeps_only_what_is_listed() {
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<HashSet<_>>();
        let closed = Closed { open: ids(&["open"]), hidden: ids(&["secret"]), private: ids(&["dm-1", "dm-1-2"]), messages: ids(&["m9"]) };
        let line = |room: &str, event: &str, reason: &str| json!({
            "atMicros": 1, "botUserId": 5, "event": event, "channelId": room, "actorUserId": 7, "messageId": "m1", "reason": reason, "later": "x",
        });
        let out = mask(vec![
            line("open", "post_refused", "not in secret, dm-1-2 or dm-1"),
            line("secret", "post_refused", "secret is closed"),
            line("secret", "channel_revoked", "rude in there"),
            line("dm-1-2", "post", ""),
            line("never asked about", "post", ""),
            json!({"event": "post", "channelId": "open", "replyTo": "m9"}),
            json!({"event": "ai_allowed", "actorUserId": 7}),
        ], &closed);
        let mut open = line("open", "post_refused", "not in a room you cannot open, a private chat or a private chat");
        assert_eq!(out[0], open);
        open = json!({"atMicros": 1, "botUserId": 5, "event": "post_refused", "reason": "a room you cannot open is closed", "hiddenRoom": true});
        assert_eq!(out[1], open);
        assert_eq!(out[2], json!({"atMicros": 1, "botUserId": 5, "event": "channel_revoked", "hiddenRoom": true}));
        assert_eq!(out[3], json!({"atMicros": 1, "botUserId": 5, "event": "post", "reason": "", "privateChat": true}));
        assert_eq!(out[4]["hiddenRoom"], true);
        assert_eq!(out[5], json!({"event": "post", "channelId": "open"}));
        assert_eq!(out[6], json!({"event": "ai_allowed", "actorUserId": 7}));
    }
}
