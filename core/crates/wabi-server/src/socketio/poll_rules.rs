// What the server itself refuses about a poll, so that an older or changed app cannot
// do it either: a vote after the end, and new answers under votes that are there.
//
// The server cannot read an encrypted message. There it stays with the app to refuse
// both (frontend/src/lib/polls/votes.ts and messageEdits.ts).

/// The words of a message as they are now, a live one's too. `None`: it is not there.
async fn words_of(state: &SioState, channel_id: &str, message_id: &str) -> crate::error::Result<Option<String>> {
    if let Some(stored) = state.app.wdb.get_message_typed(message_id).await? {
        return Ok((stored.channel_id == channel_id && !stored.is_deleted).then_some(stored.content));
    }
    Ok(state.app.session_messages.read().await.get(channel_id)
        .and_then(|messages| messages.iter().find(|view| view["id"] == message_id))
        .and_then(|view| view["text"].as_str()).map(str::to_owned))
}

/// Before a reaction is put under a message or taken away. Only for one of the ten signs
/// that vote is the message read. A vote then keeps its turn in the room until it was
/// told, so that it cannot cross with an edit of its poll. `Err`: why it is not taken.
/// Ask after this whether they may still write: they may have waited here.
async fn turn_to_vote<'a>(
    state: &'a SioState, channel_id: &str, message_id: &str, emoji_id: &str,
) -> std::result::Result<Option<crate::channel_access::MessageTurn<'a>>, Value> {
    use crate::api::ai_polls::{is_poll, is_vote, votes_too_late};
    if !is_vote(emoji_id) { return Ok(None); }
    let words = || async {
        words_of(state, channel_id, message_id).await.map_err(|error| {
            warn!("[sio] could not read message {message_id} for a vote: {error}");
            json!({"messageId": message_id, "code": "authorization_unavailable", "error": "The message could not be looked up. Nothing was changed."})
        })
    };
    if !words().await?.is_some_and(|text| is_poll(&text)) { return Ok(None); }
    let turn = crate::channel_access::message_turn(&state.app, channel_id).await;
    match words().await? {
        None => Err(json!({"messageId": message_id, "error": "Message not found in channel"})),
        Some(text) if votes_too_late(&text, emoji_id, chrono::Utc::now()) =>
            Err(json!({"messageId": message_id, "code": "poll_over", "error": "This poll has ended, so votes can't change any more."})),
        Some(_) => Ok(Some(turn)),
    }
}

/// Why an edit that `breaks` the votes on a message (`edit_breaks_votes`) is not taken, or `None` when nobody has voted.
async fn votes_hold(state: &SioState, message_id: &str, breaks: &str) -> Option<Value> {
    match state.app.wdb.list_reactions(message_id).await {
        Ok(reactions) if !reactions.iter().any(|reaction| crate::api::ai_polls::is_vote(&reaction.emote)) => None,
        Ok(_) => Some(json!({"messageId": message_id, "code": format!("poll_{breaks}"), "error": if breaks == "locked" {
            "People have already voted, so only the question and the end can change."
        } else {
            "People already put numbers under this message, so it can't become a poll."
        }})),
        Err(error) => {
            warn!("[sio] could not read the votes on message {message_id}: {error}");
            Some(json!({"messageId": message_id, "code": "authorization_unavailable", "error": "The votes could not be checked. The message was not changed."}))
        }
    }
}
