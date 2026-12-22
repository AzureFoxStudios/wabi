//! Bot account endpoints.
//!
//! Implements the generic bot platform primitive (no Hermes-specific code):
//! - POST /api/bot/create — owner-only, mints a bot account + opaque token
//! - POST /api/bot/rotate  — owner-only, rotates an existing bot's token
//! - POST /api/bot/disable — owner-only, revokes a bot token
//! - POST /api/bot/channel-access — owner-only, grants or removes one channel
//! - GET  /api/bot/channel-access?botUserId= — owner-only, lists a bot's channels
//! - POST /api/bot/unprompted — owner-only, allows untriggered posts in one channel
//! - GET  /api/bot/audit?botUserId= — owner-only, the bot's audit log, private
//!   chats masked unless the owner's setting keeps them
//! - GET  /api/bot/rooms — bot keys only, the community rooms this key opens now
//!
//! Create, rotate and a grant (`allow: true`) also need the owner's password
//! step-up from the last two minutes in `X-Stepup-Token` (question 11).
//!
//! Bot chat posts must reply (`replyTo`) to a recent message from a person in
//! the same channel that @-mentions the bot; see `crate::bot_policy`.
//!
//! A bot token is one credential per bot, but it reaches only the channels the
//! owner granted: bots cannot join channels themselves and never count as
//! admins (see `AppState::is_admin`).
//!
//! Bots authenticate with `Authorization: Bot <token>` (see auth_extractor).
//! The token is high-entropy and stored only as a hash in the bot registry.

use axum::{extract::State, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use super::ai_connect::Member;
use crate::auth_extractor::{AuthUser, STEPUP_HEADER};
use crate::bot_policy::AuditEvent;
use crate::error::{AppError, Result};
use crate::state::AppState;
use wabidb::engine::wabi_store::WabiStore;

/// The canonical username for the Hermes service bot.
/// Auto-registered on startup so cron / deliveries can emit as this bot.
pub const HERMES_BOT_USERNAME: &str = "hermes-bot";

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/create", axum::routing::post(handle_create))
        .route("/rotate", axum::routing::post(handle_rotate))
        .route("/disable", axum::routing::post(handle_disable))
        .route(
            "/project-access",
            axum::routing::post(handle_project_access),
        )
        .route(
            "/channel-access",
            axum::routing::get(handle_list_channel_access).post(handle_channel_access),
        )
        .route("/unprompted", axum::routing::post(handle_unprompted))
        .route("/audit", axum::routing::get(handle_audit))
        .route("/rooms", axum::routing::get(handle_list_own_rooms))
        .route("/send-message", axum::routing::post(handle_send_message))
        .with_state(state)
}

#[derive(Debug, Deserialize)]
struct BotCreateRequest {
    username: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BotCreateResponse {
    bot_user_id: u64,
    bot_token: String,
    username: String,
}

#[derive(Debug, Deserialize)]
struct BotUserRequest {
    #[serde(rename = "botUserId")]
    bot_user_id: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BotRotateResponse {
    bot_user_id: u64,
    bot_token: String,
}

/// The caller's X-Stepup-Token (question 11). Its owner, age and revocation
/// are checked later, under the owner operation's revocation reader. The
/// token is never logged.
fn stepup_header(headers: &axum::http::HeaderMap) -> Result<String> {
    headers
        .get(STEPUP_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| {
            AppError::Unauthorized(
                "Step-up authentication required: present an X-Stepup-Token from POST /api/auth/stepup".into(),
            )
        })
}

/// Require that the authenticated user is the server owner.
async fn require_owner(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_bot || !state.is_owner(auth.user_id).await {
        return Err(AppError::Forbidden(
            "Only the server owner can manage bots".into(),
        ));
    }
    Ok(())
}

/// POST /api/bot/create — create a bot account and mint its first token.
async fn handle_create(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    Json(req): Json<BotCreateRequest>,
) -> Result<Json<BotCreateResponse>> {
    require_owner(&state, &auth).await?;
    // Minting a bot key needs a recent owner password step-up (question 11).
    let stepup = stepup_header(&headers)?;

    let username = req.username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::BadRequest("Bot username cannot be empty".into()));
    }
    if state.wdb.get_user_by_username(&username).await?.is_some() {
        return Err(AppError::BadRequest("Username already taken".into()));
    }

    // Bots have no password: store a random bcrypt hash so password login
    // always fails and the account can never be used as a human login.
    let dummy_password = bcrypt::hash(&uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
    // Claiming a name waits for GRANTS, as registration does. Taken before the
    // owner operation so the order matches registration: GRANTS, then the
    // instance gate and owner lock it reaches through claim_ownership.
    let _grants_guard = super::invites::GRANTS.lock().await;
    state
        .owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
            let user_id = state
                .wdb
                .create_user(&username, Some(&username.to_lowercase()), &dummy_password)
                .await?;
            let (bot_token, _record) = state.bot_registry.create(user_id).await?;
            Ok(Json(BotCreateResponse {
                bot_user_id: user_id,
                bot_token,
                username,
            }))
        })
        .await
}

/// POST /api/bot/rotate — invalidate a bot's current token and mint a new one.
async fn handle_rotate(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    Json(req): Json<BotUserRequest>,
) -> Result<Json<BotRotateResponse>> {
    require_owner(&state, &auth).await?;
    // Minting a bot key needs a recent owner password step-up (question 11).
    let stepup = stepup_header(&headers)?;
    let actor = auth.user_id;
    let bot_user_id = req.bot_user_id;

    let result = state
        .owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
            let bot_token = state
                .bot_registry
                .rotate(req.bot_user_id)
                .await?
                .ok_or_else(|| AppError::NotFound(format!("Bot {} not found", req.bot_user_id)))?;
            Ok(Json(BotRotateResponse {
                bot_user_id: req.bot_user_id,
                bot_token,
            }))
        })
        .await;
    if result.is_ok() {
        state.bot_policy.record(AuditEvent::new(bot_user_id, "token_rotated").actor(actor)).await;
    }
    result
}

/// POST /api/bot/disable — revoke a bot's token and disable the account.
async fn handle_disable(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<BotUserRequest>,
) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    let actor = auth.user_id;
    let bot_user_id = req.bot_user_id;

    let result = state
        .owner_bot_operation(auth, move |state| async move {
            if !state.bot_registry.disable(req.bot_user_id).await? {
                return Err(AppError::NotFound(format!(
                    "Bot {} not found",
                    req.bot_user_id
                )));
            }
            Ok(Json(
                json!({ "success": true, "botUserId": req.bot_user_id }),
            ))
        })
        .await;
    if result.is_ok() {
        state.bot_policy.record(AuditEvent::new(bot_user_id, "disabled").actor(actor)).await;
    }
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotProjectAccessRequest {
    bot_user_id: u64,
    channel_id: String,
    allow: bool,
}

/// POST /api/bot/project-access — owner-controlled admission to one Project.
async fn handle_project_access(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    Json(req): Json<BotProjectAccessRequest>,
) -> Result<Json<serde_json::Value>> {
    set_bot_channel_access(state, auth, &headers, req, true).await
}

/// POST /api/bot/channel-access — owner-controlled admission to any ordinary
/// channel. Bots cannot join channels themselves, so this is the only way a
/// bot gains a channel. DMs and groups are refused: their membership belongs
/// to the people in them, not to the server owner.
async fn handle_channel_access(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    Json(req): Json<BotProjectAccessRequest>,
) -> Result<Json<serde_json::Value>> {
    set_bot_channel_access(state, auth, &headers, req, false).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotChannelListQuery {
    bot_user_id: u64,
}

/// GET /api/bot/channel-access?botUserId= — every ordinary channel a bot is a
/// member of, so an owner can review (and revoke) a bot's reach, including
/// channels it joined itself before bots needed a grant. DMs and groups the
/// bot was added to are private chats: they are given only as
/// `privateChatCount`, never by id or name. This does not hide them from the
/// owner holding the bot's token, who can act as the bot.
async fn handle_list_channel_access(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    axum::extract::Query(query): axum::extract::Query<BotChannelListQuery>,
) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    if !state.bot_registry.is_bot(query.bot_user_id).await {
        return Err(AppError::NotFound("Bot not found".into()));
    }
    let unprompted = state.bot_policy.unprompted_channels(query.bot_user_id).await;
    let (conversations, ordinary): (Vec<_>, Vec<_>) = state
        .wdb
        .list_channels(Some(query.bot_user_id))
        .await?
        .into_iter()
        .partition(|channel| crate::channel_access::is_conversation(channel.channel_kind));
    let channels: Vec<serde_json::Value> = ordinary
        .into_iter()
        .map(|channel| json!({
            "unprompted": unprompted.contains(&channel.channel_id),
            "channelId": channel.channel_id,
            "name": channel.name,
            "kind": channel.channel_kind,
        }))
        .collect();
    Ok(Json(json!({
        "botUserId": query.bot_user_id,
        "channels": channels,
        "privateChatCount": conversations.len(),
    })))
}

/// The community rooms a bot can open right now, as (id, name, kind). Each room
/// passes the same decision as the content routes (`channel_access::require_access`:
/// channel ban, role gate, membership, human space). DMs and groups are left out
/// without a count or a hint. Call it under the membership gate.
async fn rooms_open_to(state: &AppState, bot: i64) -> Result<Vec<(String, String, String)>> {
    let mut rooms = Vec::new();
    for channel in state.wdb.list_channels(Some(bot as u64)).await? {
        if crate::channel_access::is_conversation(channel.channel_kind) {
            continue;
        }
        match crate::channel_access::require_access(state, bot, &channel.channel_id).await {
            Ok(room) => {
                let kind = super::channels::channel_kind_to_type(room.channel_kind, room.asset_storage);
                rooms.push((room.channel_id, room.name, kind));
            }
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(rooms)
}

/// The rooms an AI connection for the whole server reaches for one member: those
/// open to its bot that the member can open too. Nothing here is remembered.
/// Says nothing about the bot's key or a pause; `rooms_shared_with` does.
pub(super) async fn rooms_shared_by(state: &AppState, bot: i64, member: i64) -> Result<Vec<serde_json::Value>> {
    let _membership = state.membership_gate.read().await;
    let mut rooms = rooms_open_to(state, bot).await?;
    // A fixed order: people read this list, and an AI reads it in pages.
    rooms.sort_by_cached_key(|(id, name, _)| (name.to_lowercase(), id.clone()));
    let mut shared = Vec::new();
    for (id, name, kind) in rooms {
        match crate::channel_access::require_access(state, member, &id).await {
            Ok(_) => shared.push(json!({ "id": id, "name": name, "kind": kind })),
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(shared)
}

/// `rooms_shared_by` for a tool call: the bot's key must still be good and bots
/// not paused, asked last as in `handle_list_own_rooms`. The member must still
/// be allowed after the wait for the gate.
pub(super) async fn rooms_shared_with(state: &AppState, bot: &AuthUser, member: &Member) -> Result<Vec<serde_json::Value>> {
    let rooms = rooms_shared_by(state, bot.user_id, member.id).await?;
    member.require_allowed(state).await?;
    let _current = bot.admit_current(state).await?;
    Ok(rooms)
}

/// GET /api/bot/rooms, so an AI connector can offer a choice without guessing ids.
async fn handle_list_own_rooms(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/rooms".into()));
    }
    let _membership = state.membership_gate.read().await;
    let rooms: Vec<_> = rooms_open_to(&state, auth.user_id).await?.into_iter()
        .map(|(id, name, kind)| json!({ "id": id, "name": name, "kind": kind }))
        .collect();
    // Last, so a key the owner replaced meanwhile gets no list, and a rotation
    // waits for none of the room decisions above.
    let _current = auth.admit_current(&state).await?;
    Ok(Json(json!({
        "bot": { "id": auth.user_id, "username": auth.username },
        "rooms": rooms,
    })))
}

/// No AI account is put in a human space, nor in any room while the marks
/// cannot be read: it would look let in and still be refused everywhere.
pub(super) async fn refuse_human_space(state: &AppState, channel: &wabidb::domain::Channel) -> Result<()> {
    if crate::ai_spaces::load(&state.config.data_dir).is_err() {
        return Err(AppError::Conflict("The human space settings cannot be read, so no bot can be let in; reset or repair them first".into()));
    }
    if crate::ai_spaces::is_human_space(state, channel).await {
        return Err(AppError::BadRequest("This is a human space; make it an AI space before letting a bot in".into()));
    }
    Ok(())
}

async fn set_bot_channel_access(
    state: Arc<AppState>,
    auth: AuthUser,
    headers: &axum::http::HeaderMap,
    req: BotProjectAccessRequest,
    projects_only: bool,
) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    // Granting needs a recent owner password step-up (question 11); removing
    // a grant does not.
    let stepup = if req.allow { Some(stepup_header(headers)?) } else { None };
    let actor = auth.user_id;
    let (bot_user_id, channel_id, allow) = (req.bot_user_id, req.channel_id.clone(), req.allow);
    // Serialize admission changes with in-flight channel, Project and wiki
    // writes, so a removed bot cannot commit after revocation completes.
    let membership = state.membership_gate.clone().write_owned().await;
    let operation = move |state: Arc<AppState>| async move {
    let _membership = membership;
    if !state.bot_registry.is_bot(req.bot_user_id).await {
        return Err(AppError::NotFound("Bot not found".into()));
    }
    let conversation_refused = || AppError::BadRequest("Bots cannot be granted DMs or groups; their members decide who joins".into());
    let channel = match state.wdb.get_channel(&req.channel_id).await? {
        Some(channel) => channel,
        // DM ids are deterministic: a missing one answers like an existing
        // DM, so bot settings cannot tell the owner who has a DM with whom.
        None if req.channel_id.starts_with("dm-") => return Err(conversation_refused()),
        None => return Err(AppError::NotFound(if projects_only { "Project channel not found" } else { "Channel not found" }.into())),
    };
    // Checked before the Project kind, so both routes refuse a DM alike.
    if crate::channel_access::is_conversation(channel.channel_kind) {
        return Err(conversation_refused());
    }
    if projects_only && !matches!(channel.channel_kind, wabidb::domain::ChannelKind::Planning | wabidb::domain::ChannelKind::Lore) {
        return Err(AppError::BadRequest("Bot project access requires a Planning or Project channel".into()));
    }
    // Placing an AI account in a human space would promise access it does not
    // get. Taking one out always works.
    if req.allow {
        refuse_human_space(&state, &channel).await?;
    }
    let member = crate::channel_access::is_member(&state, req.bot_user_id as i64, &req.channel_id).await?;
    if req.allow && !member {
        state.wdb.add_channel_member(&req.channel_id, req.bot_user_id, wabidb::domain::MemberRole::Member).await?;
        crate::socketio::announce_new_shared_members(&state, &req.channel_id, req.bot_user_id as i64);
    } else if !req.allow && member {
        state.wdb.remove_channel_member(&req.channel_id, req.bot_user_id).await?;
        crate::socketio::announce_hidden_after_loss(&state, vec![req.channel_id.clone()], Some(req.bot_user_id as i64));
    }
    if !req.allow {
        // A later re-grant starts trigger-only again.
        state.bot_policy.set_unprompted(req.bot_user_id, &req.channel_id, false).await
            .map_err(|error| AppError::Internal(format!("bot post policy: {error}")))?;
    }
    Ok(Json(json!({ "botUserId": req.bot_user_id, "channelId": req.channel_id, "allowed": req.allow })))
    };
    let result = match stepup {
        Some(stepup) => state.owner_bot_operation_stepped_up(auth, stepup, operation).await,
        None => state.owner_bot_operation(auth, operation).await,
    };
    if result.is_ok() {
        let event = if allow { "channel_granted" } else { "channel_revoked" };
        state.bot_policy.record(AuditEvent::new(bot_user_id, event).channel(&channel_id).actor(actor)).await;
    }
    result
}

/// Let the AIs connected to the whole server into a room the owner is just
/// making. Unlike `set_bot_channel_access` this asks for no password again: the
/// room is new and empty, and the owner let these AIs onto the server with their
/// password. Call it only for a room made in the same request.
pub(super) async fn let_connected_ais_in(state: &Arc<AppState>, auth: &AuthUser, channel_id: &str) -> Result<()> {
    let membership = state.membership_gate.clone().write_owned().await;
    let (actor, channel_id) = (auth.user_id, channel_id.to_owned());
    state.owner_bot_operation(auth.clone(), move |state| async move {
        let _membership = membership;
        let channel = state.wdb.get_channel(&channel_id).await?.ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
        refuse_human_space(&state, &channel).await?;
        let mut any = false;
        for (connection, _) in state.ai_connections.reaching(&crate::ai_connections::Reach::WholeServer).await {
            let bot = connection.bot_user_id;
            if !super::ai_connect::bot_works(&state, &connection).await? {
                continue;
            }
            any = true;
            if !crate::channel_access::is_member(&state, bot as i64, &channel_id).await? {
                state.wdb.add_channel_member(&channel_id, bot, wabidb::domain::MemberRole::Member).await?;
                crate::socketio::announce_new_shared_members(&state, &channel_id, bot as i64);
                state.bot_policy.record(AuditEvent::new(bot, "channel_granted").channel(&channel_id).actor(actor)).await;
            }
        }
        if any { Ok(()) } else { Err(AppError::BadRequest("No AI is connected to this server yet. Connect one under Server Center > AI.".into())) }
    }).await
}

/// POST /api/bot/unprompted — owner allows (or stops allowing) one bot to post
/// in one granted channel without a trigger, e.g. for scheduled summaries.
async fn handle_unprompted(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<BotProjectAccessRequest>,
) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    let actor = auth.user_id;
    // A revoke holds the membership writer while it removes the bot and
    // clears this exception. Holding the reader from the membership check to
    // the policy write keeps an allow from landing after that revoke. The
    // operation is owned, so a caller that goes away mid-write cannot leave
    // the file and the running server disagreeing.
    let membership = state.membership_gate.clone().read_owned().await;
    state.owner_bot_operation(auth, move |state| async move {
        let _membership = membership;
        if !state.bot_registry.is_bot(req.bot_user_id).await {
            return Err(AppError::NotFound("Bot not found".into()));
        }
        if req.allow {
            // The members of a DM or group decide who joins and chose a
            // trigger-only bot; the owner cannot lift that for them.
            let refused = || AppError::BadRequest("Unprompted posts cannot be allowed in DMs or groups".into());
            let channel = match state.wdb.get_channel(&req.channel_id).await? {
                Some(channel) => channel,
                // A missing DM id answers like an existing DM, so this
                // route cannot tell the owner who has a DM with whom.
                None if req.channel_id.starts_with("dm-") => return Err(refused()),
                None => return Err(AppError::NotFound("Channel not found".into())),
            };
            if crate::channel_access::is_conversation(channel.channel_kind) {
                return Err(refused());
            }
        }
        if req.allow && !crate::channel_access::is_member(&state, req.bot_user_id as i64, &req.channel_id).await? {
            return Err(AppError::BadRequest("Grant the bot this channel before allowing unprompted posts".into()));
        }
        state
            .bot_policy
            .set_unprompted(req.bot_user_id, &req.channel_id, req.allow)
            .await
            .map_err(|error| AppError::Internal(format!("bot post policy: {error}")))?;
        let event = if req.allow { "unprompted_allowed" } else { "unprompted_removed" };
        state
            .bot_policy
            .record(AuditEvent::new(req.bot_user_id, event).channel(&req.channel_id).actor(actor))
            .await;
        Ok(Json(json!({ "botUserId": req.bot_user_id, "channelId": req.channel_id, "unprompted": req.allow })))
    }).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotAuditQuery {
    bot_user_id: u64,
    #[serde(default)]
    limit: Option<usize>,
}

/// GET /api/bot/audit?botUserId=&limit= — owner-only: the newest audit
/// entries for one bot (default 100, at most 1000), oldest first. DMs and
/// groups appear only as "a private chat", without ids, unless the owner's
/// `bot_activity_log` setting keeps the ids; the file holds them either way.
async fn handle_audit(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    axum::extract::Query(query): axum::extract::Query<BotAuditQuery>,
) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    if !state.bot_registry.is_bot(query.bot_user_id).await {
        return Err(AppError::NotFound("Bot not found".into()));
    }
    let entries = state
        .bot_policy
        .read_audit(query.bot_user_id, query.limit.unwrap_or(100))
        .await
        .map_err(|error| AppError::Internal(format!("bot audit: {error}")))?;
    if state.bot_log_keeps_private_chat_ids().await {
        return Ok(Json(json!({ "botUserId": query.bot_user_id, "entries": entries, "privateChatIds": "kept" })));
    }
    let strings = |entries: &[serde_json::Value], key: &str| -> std::collections::HashSet<String> {
        entries.iter().filter_map(|entry| entry[key].as_str().map(str::to_owned)).collect()
    };
    let mut private_ids = std::collections::HashSet::new();
    for id in strings(&entries, "channelId") {
        if crate::channel_access::is_private_chat_id(&state, &id).await? {
            private_ids.insert(id);
        }
    }
    // An entry of an ordinary room can name a message of a private chat: a
    // refused post keeps whatever the bot sent. A removed message still counts.
    let mut private_message_ids = std::collections::HashSet::new();
    for id in strings(&entries, "replyTo").into_iter().chain(strings(&entries, "messageId")) {
        if let Some(message) = state.wdb.get_message_typed(&id).await? {
            if crate::channel_access::is_private_chat_id(&state, &message.channel_id).await? {
                private_ids.insert(message.channel_id);
                private_message_ids.insert(id);
            }
        }
    }
    let entries = crate::bot_policy::mask_private_chats(entries, &private_ids, &private_message_ids);
    Ok(Json(json!({ "botUserId": query.bot_user_id, "entries": entries, "privateChatIds": "masked" })))
}

/// POST /api/bot/send-message — send a message as the authenticated bot.
///
/// Accepts `Bot <token>` auth (resolved by AuthUser's extractor). Writes the
/// message to WDB via the same path as REST /api/messages, then broadcasts it
/// over the live Socket.IO layer so connected clients receive it in real
/// time, and fires webhook delivery (H1b).
async fn handle_send_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<BotSendMessageRequest>,
) -> Result<Json<BotSendMessageResponse>> {
    post_as_bot(state, auth, req, None).await
}

/// The private chat of an AI with the member whose sign-in it works with
/// (`ai_private_chat`). Never true for a bot that posts with its own key.
fn in_own_chat(bot: u64, channel_id: &str, member: Option<Member>) -> bool {
    member.is_some_and(|member| channel_id == super::ai_private_chat::chat_id(member.id, bot as i64))
}

/// `handle_send_message`, also for an AI invite: then `member` is the person
/// whose sign-in the AI works with. The post needs their right to write there
/// as well, checked under the same lock, and the bot log names them.
pub(super) async fn post_as_bot(
    state: Arc<AppState>,
    auth: AuthUser,
    req: BotSendMessageRequest,
    member: Option<Member>,
) -> Result<Json<BotSendMessageResponse>> {
    let by_member = |event: AuditEvent| match member {
        Some(member) => event.actor(member.id),
        None => event,
    };
    if !auth.is_bot {
        return Err(AppError::Forbidden(
            "Only bot accounts can use /api/bot/send-message".into(),
        ));
    }
    let sender_id = auth.user_id as u64;
    let sender_username = auth.username.clone();

    // Hold channel admission from the membership check to the write, as
    // /api/messages does: a revoke takes the writer, so it cannot return
    // while this post is between its check and its commit.
    let membership = state.membership_gate.clone().read_owned().await;
    // The bot token was checked before the wait above. Recheck it and hold
    // it to the commit, so a disable or rotation that has returned is never
    // followed by a post from the old token. Lock order is membership ->
    // retention -> credential, so a rotation or disable never waits on a post
    // that is itself waiting for retention.
    // Reuse the same WDB write path as REST /api/messages.
    let (credential, retention_guard) = match authorize_bot_post(&state, &auth, &req, member).await {
        Ok(admitted) => admitted,
        Err(error) => {
            drop(membership);
            state
                .bot_policy
                .record_repeatable(by_member(
                    AuditEvent::new(sender_id, "post_refused")
                        .channel(&req.channel_id)
                        .reply_to(req.reply_to.as_deref())
                        .reason(&error.to_string()),
                ))
                .await;
            return Err(error);
        }
    };
    let created_at_micros = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0);

    let channel_force_spoiler = state
        .wdb
        .get_channel(&req.channel_id)
        .await
        .ok()
        .flatten()
        .map(|c| c.force_spoiler)
        .unwrap_or(false);
    let is_spoiler = req.is_spoiler || channel_force_spoiler;

    let message_id = state
        .wdb
        .send_message(&req.channel_id, sender_id, &req.content, is_spoiler, &[])
        .await?;
    drop(retention_guard);
    drop(credential);
    drop(membership);
    state
        .bot_policy
        .record(by_member(
            AuditEvent::new(sender_id, "post")
                .channel(&req.channel_id)
                .message(&message_id)
                .reply_to(req.reply_to.as_deref()),
        ))
        .await;

    let message_view = json!({
        "id": message_id.clone(),
        "user": sender_username,
        "userId": format!("user-{}", sender_id),
        "senderStableId": format!("user-{}", sender_id),
        "text": req.content,
        "timestamp": created_at_micros / 1000,
        "bornAt": created_at_micros / 1000,
        "type": req.message_type.clone().unwrap_or_else(|| "text".into()),
        "isBot": true,
    });

    // As for a person's private message: every device of the member hears it,
    // also with the chat closed, and their phone is woken with the AI's name and
    // no text. No webhook gets a private chat.
    if let Some(member) = member.filter(|_| in_own_chat(sender_id, &req.channel_id, member)) {
        if let Some(io) = state.socket_io() {
            let _ = io.to(format!("user-{}", member.id)).emit("message", &json!({ "channelId": &req.channel_id, "message": message_view })).await;
        }
        super::push::spawn_notify(state.clone(), member.id, super::push::PushKind::DirectMessage, sender_username.clone(), req.channel_id.clone());
        return Ok(Json(BotSendMessageResponse {
            message_id,
            channel_id: req.channel_id,
            content: req.content,
            username: sender_username,
            is_bot: true,
        }));
    }

    // Broadcast to all connected socket clients in the channel.
    let msg_payload = json!({
        "channelId": &req.channel_id,
        "message": message_view,
    });
    if let Some(io) = state.socket_io() {
        let ch = req.channel_id.clone();
        let payload = msg_payload.clone();
        tokio::spawn(async move {
            let _ = io.to(ch).emit("message", &payload).await;
        });
    }

    // H1b: fire webhook delivery for this message.
    crate::bot_delivery::deliver_unless_human_space(
        &state,
        req.channel_id.clone(),
        crate::bot_delivery::MessageCreatedPayload {
            channel_id: req.channel_id.clone(),
            message_id: message_id.clone(),
            content: req.content.clone(),
            author: sender_username.clone(),
            timestamp: created_at_micros / 1000,
        },
    )
    .await;

    Ok(Json(BotSendMessageResponse {
        message_id,
        channel_id: req.channel_id,
        content: req.content,
        username: sender_username,
        is_bot: true,
    }))
}

/// Ensure the Hermes service bot exists and return its token.
/// Called once on startup; idempotent if the bot already exists.
pub async fn ensure_hermes_bot(state: &AppState) -> Result<String> {
    // Check if a bot with username "hermes-bot" already exists.
    if let Ok(Some(user)) = state.wdb.get_user_by_username(HERMES_BOT_USERNAME).await {
        // Verify it's registered as a bot in the registry; if not, re-create
        // the token record.
        if state.bot_registry.is_bot(user.user_id).await {
            // Token is one-shot at creation; store in memory for internal use.
            // The token is never exposed via API — only the server process uses it.
            tracing::info!(
                "[bot:hermes] bot account already exists (id={})",
                user.user_id
            );
            return Ok(format!("user-{}", user.user_id));
        }
    }
    // No existing bot — create one via the registry.
    let dummy_password = bcrypt::hash(&uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)
        .map_err(|e| AppError::Internal(format!("bcrypt error: {e}")))?;
    // Claiming a name waits for GRANTS, as registration does.
    let grants_guard = super::invites::GRANTS.lock().await;
    let user_id = state
        .wdb
        .create_user(
            HERMES_BOT_USERNAME,
            Some(&HERMES_BOT_USERNAME.to_lowercase()),
            &dummy_password,
        )
        .await
        .map_err(|e| AppError::Internal(format!("create_user failed: {e}")))?;
    drop(grants_guard);
    let (_token, _) = state.bot_registry.create(user_id).await?;
    tracing::info!(
        "[bot:hermes] registered hermes-bot account (id={})",
        user_id
    );
    Ok(format!("user-{}", user_id))
}

/// A member's AI does not say what the server's word filters stop the member
/// from saying. The text is only refused: the member is not timed out or banned
/// for words an AI chose. A filter that only flags lets it through, unflagged.
/// The owner is not filtered in chat either.
///
/// The member's private chat with their AI counts as private: filters stay out of
/// it unless the owner switched them on for private chats.
async fn require_unfiltered(state: &AppState, member: i64, content: &str, private: bool) -> Result<()> {
    use super::server_center::SafetyAction;
    if state.is_owner(member).await
        || super::server_center::safety_treatment(state, member, true).await == super::server_center::SafetyTreatment::Skip
    {
        return Ok(());
    }
    let rule = super::server_center::evaluate_safety_rules(&state.config.data_dir, content, private)
        .map_err(|error| AppError::Internal(format!("Safety policy is unreadable; bot post refused: {error}")))?;
    match rule {
        Some(rule) if !matches!(rule.action, SafetyAction::Flag) => {
            // In the words the member would get (`messages::send_message`): the
            // name of a rule may be a note for staff.
            Err(AppError::Forbidden(match rule.reason {
                Some(reason) if !matches!(rule.action, SafetyAction::Delete) => reason,
                None if !matches!(rule.action, SafetyAction::Delete) => format!("Safety rule: {}", rule.name),
                _ => format!("Message blocked by server safety rule: {}", rule.name),
            }))
        }
        _ => Ok(()),
    }
}

/// Every check a bot post must pass before it is stored: channel access,
/// moderation, the current credential, encryption, retention mode, and the
/// trigger rule. Call under the membership gate. On success the caller holds
/// the returned credential and retention guards until the commit. Retention
/// is taken before the credential, so a rotation or disable never waits on a
/// post that is itself waiting for retention. Once the credential is held,
/// nothing here may take the bot registry lock again (`admit_current`,
/// `BotRegistry::authenticate`): that reader would wait for ever behind a
/// rotation or disable queued on the held one. `is_bot`, and the role checks
/// that use it, do not take that lock.
async fn authorize_bot_post<'a>(
    state: &'a AppState,
    auth: &AuthUser,
    req: &BotSendMessageRequest,
    member: Option<Member>,
) -> Result<(
    crate::auth_extractor::CurrentAuthorizationGuard,
    tokio::sync::MutexGuard<'a, ()>,
)> {
    if let Some(member) = member {
        crate::channel_access::require_chat_participation(state, member.id, &req.channel_id).await?;
        require_unfiltered(state, member.id, &req.content, in_own_chat(auth.user_id as u64, &req.channel_id, Some(member))).await?;
    }
    // A member's AI is told about the bot, not about the member.
    let about_the_bot = |error| match error {
        AppError::Restricted { code, message, until } => {
            AppError::Restricted { code, message: message.replacen("You are", "Bot is", 1), until }
        }
        other => other,
    };
    let channel = crate::channel_access::require_participation(state, auth.user_id, &req.channel_id).await.map_err(about_the_bot)?;
    // Answer 14: bots hold no staff rank, so they never post in an
    // Announcement channel.
    crate::channel_access::require_announcement_poster(state, auth.user_id, channel.channel_kind).await?;
    // Read before the retention lock: it may read a file.
    let hidden_before = crate::ai_spaces::hidden_before(state, &channel).await;
    let retention_guard = state.retention_policy_lock.lock().await;
    // After the last long wait, and before the bot's credential is held.
    if let Some(member) = member {
        member.require_allowed(state).await?;
        crate::channel_access::require_unrestricted(state, member.id, &req.channel_id).await?;
    }
    crate::channel_access::require_unrestricted(state, auth.user_id, &req.channel_id).await.map_err(about_the_bot)?;
    let credential = auth.admit_current(state).await?;
    crate::api::e2ee::require_bot_post_allowed(state, &credential, &req.channel_id).await?;
    if state
        .channel_auto_delete_label
        .read()
        .await
        .get(&req.channel_id)
        .is_some_and(|label| label == "live")
    {
        return Err(AppError::BadRequest(
            "Bot sends are unavailable in Live rooms because this endpoint stores messages".into(),
        ));
    }
    require_trigger(
        state,
        &credential,
        auth.user_id as u64,
        &req.channel_id,
        channel.channel_kind,
        req.reply_to.as_deref(),
        hidden_before,
        member,
    )
    .await?;
    Ok((credential, retention_guard))
}

/// A bot may post only in reply to a recent message from a person, in the
/// same channel, that @-mentions the bot, unless the owner allowed
/// unprompted posts for this bot in this channel. Text the bot read in one
/// channel therefore cannot make it post anywhere a person did not call it.
/// With the exception a post needs no call, but a message it names must still
/// be one of this channel. A DM or group never takes the exception, even one
/// stored before the route refused it there. The one private chat that takes
/// posts without a call is that of an AI with the member it works for.
async fn require_trigger(
    state: &AppState,
    credential: &crate::auth_extractor::CurrentAuthorizationGuard,
    bot_user_id: u64,
    channel_id: &str,
    kind: wabidb::domain::ChannelKind,
    reply_to: Option<&str>,
    hidden_before: Option<i64>,
    member: Option<Member>,
) -> Result<()> {
    if in_own_chat(bot_user_id, channel_id, member) {
        return Ok(());
    }
    let unprompted = !crate::channel_access::is_conversation(kind)
        && state.bot_policy.allows_unprompted(bot_user_id, channel_id).await;
    let refuse = |reason: &str| Err(AppError::Forbidden(reason.into()));
    let Some(reply_to) = reply_to.filter(|id| !id.is_empty()) else {
        if unprompted {
            return Ok(());
        }
        return refuse("Bot posts must reply (replyTo) to a recent message that @-mentions the bot");
    };
    // Missing and other-channel triggers get the same answer, so a bot cannot
    // probe which message IDs exist elsewhere. So does one written while the
    // room was a human space, which the bot may not read either.
    let Some(trigger) = state
        .wdb
        .get_message_typed(reply_to)
        .await?
        .filter(|message| !message.is_deleted && message.channel_id == channel_id
            && !crate::ai_spaces::is_hidden(hidden_before, message.created_at_micros))
    else {
        return refuse("The trigger message is not in this channel");
    };
    if unprompted {
        return Ok(());
    }
    if trigger.author_user_id == bot_user_id || credential.is_bot_user(state, trigger.author_user_id).await {
        return refuse("Only a person's message can trigger a bot post");
    }
    let age = crate::bot_policy::now_micros() - trigger.created_at_micros;
    if age > crate::bot_policy::TRIGGER_MAX_AGE_MICROS {
        return refuse("The trigger message is too old (15 minute limit)");
    }
    let bot = state
        .wdb
        .get_user(bot_user_id)
        .await?
        .ok_or_else(|| AppError::Forbidden("Bot account is unavailable".into()))?;
    let mentioned = crate::bot_policy::mentions(&trigger.content, &bot.username)
        || bot
            .handle
            .as_deref()
            .is_some_and(|handle| crate::bot_policy::mentions(&trigger.content, handle));
    if !mentioned {
        return refuse("The trigger message does not @-mention this bot");
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub(super) struct BotSendMessageRequest {
    channel_id: String,
    content: String,
    message_type: Option<String>,
    #[serde(default)]
    is_spoiler: bool,
    /// The message this post answers: a recent message from a person in the
    /// same channel that @-mentions the bot.
    #[serde(default, alias = "replyTo")]
    reply_to: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotSendMessageResponse {
    pub(super) message_id: String,
    channel_id: String,
    content: String,
    username: String,
    is_bot: bool,
}
