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
//! - /api/bot/sponsor, /sponsor/share, /sponsors, /sponsors/reset — which member
//!   pays for a bot; see `super::bot_sponsors`
//! - /api/bot/member-ai/… — members' own AIs; see `super::member_ai`. No route
//!   gives anybody a new key for one of those, and a retired one gets no room
//! - GET  /api/bot/rooms — bot keys only, the community rooms this key opens now
//!
//! Create, rotate and a grant (`allow: true`) also need the owner's password
//! step-up from the last two minutes in `X-Stepup-Token` (question 11).
//!
//! - GET  /api/bot/may-answer?channelId=&replyTo= — bot keys only: what
//!   send-message would say to an answer now, with nothing taken or logged
//! - GET  /api/bot/inbox?after=&wait= — bot keys only: what is meant for this bot
//!   (`crate::bot_inbox`)
//! - GET, PUT /api/bot/commands — bot keys only: this bot's own commands
//! - GET  /api/bot/channel-commands?channelId= — people who can open the channel: the
//!   commands of the bots in it
//! - POST /api/bot/picture — owner-only, the picture of a bot or an address
//! - /api/bot/addresses/… — owner-only, addresses that post; see `super::bot_hooks`
//!
//! Bot chat posts must reply (`replyTo`) to a recent message in the same
//! channel that calls the bot, with an @ or with one of its commands; see `crate::bot_policy`. A registered
//! member can write that message anywhere, another bot only in a room marked as
//! an AI space and within the owner's limits; see `crate::bot_conversation`.
//! No call is needed where the owner allowed unprompted posts, nor in an
//! Announcement channel this AI was picked for (`server_center`).
//!
//! A bot token is one credential per bot, but it reaches only the channels the
//! owner granted: bots cannot join channels themselves and never count as
//! admins (see `AppState::is_admin`).
//!
//! Bots authenticate with `Authorization: Bot <token>` (see auth_extractor).
//! The token is high-entropy and stored only as a hash in the bot registry.

use axum::{extract::State, http::StatusCode, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::HashSet, sync::Arc};

use super::ai_connect::Member;
use super::server_center::{SafetyAction, SafetyRule};
use crate::auth_extractor::{AuthUser, STEPUP_HEADER};
use crate::bot_conversation::{Call, Floor, Limits, Place};
use crate::bot_policy::AuditEvent;
use crate::error::{AppError, Result};
use crate::state::{AiTalkPolicy, AppState};
use wabidb::engine::wabi_store::WabiStore;

/// The bot account every server made for itself at its first start until December 2026.
/// Nothing used it, so a new server starts without one. Servers from before keep theirs,
/// and on every server the name and its look-alikes stay closed (`is_service_bot_name`).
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
        .route("/keys-after-handover", axum::routing::get(handle_keys_after_handover))
        .route("/keys-after-handover/known", axum::routing::post(handle_keys_known))
        .route("/unprompted", axum::routing::post(handle_unprompted))
        .route("/audit", axum::routing::get(handle_audit))
        .route("/list", axum::routing::get(handle_list_bots))
        .route("/rooms", axum::routing::get(handle_list_own_rooms))
        .route("/send-message", axum::routing::post(handle_send_message))
        .route("/may-answer", axum::routing::get(handle_may_answer))
        .route("/inbox", axum::routing::get(handle_inbox))
        .route("/commands", axum::routing::put(handle_put_commands).get(handle_get_commands))
        .route("/channel-commands", axum::routing::get(handle_channel_commands))
        .route("/picture", axum::routing::post(handle_picture))
        .merge(super::bot_hooks::routes())
        .merge(super::bot_sponsors::routes())
        .nest("/member-ai", super::member_ai::routes())
        .nest("/ais", super::ai_list::routes())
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
pub(super) fn stepup_header(headers: &axum::http::HeaderMap) -> Result<String> {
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
pub(super) async fn require_owner(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_bot || auth.is_guest || !state.is_owner(auth.user_id).await {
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

    let username = super::user::account_username(req.username.trim().trim_start_matches('@')).map_err(AppError::BadRequest)?;
    let actor = auth.user_id;
    // Claiming a name waits for GRANTS, as registration does. The order matches
    // registration and `ai_connect`: GRANTS, then the membership gate, then the instance
    // gate and owner lock.
    let grants_guard = super::invites::GRANTS.lock().await;
    let membership = state.membership_gate.clone().write_owned().await;
    let made = state
        .owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
            let _membership = membership;
            let account = super::ai_list::make_account(&state, &username).await?;
            Ok(Json(BotCreateResponse {
                bot_user_id: account.bot,
                bot_token: account.key,
                username,
            }))
        })
        .await;
    drop(grants_guard);
    if let Ok(Json(bot)) = &made {
        state.bot_policy.record(AuditEvent::new(bot.bot_user_id, "created").actor(actor)).await;
        crate::socketio::announce_account(&state, bot.bot_user_id as i64).await;
    }
    made
}

/// The commands and the address of a bot that is off. Both are dead without this as well:
/// it only keeps the files short, and tells a program that waits.
pub(super) fn forget_what_it_was(state: &AppState, bot: u64) {
    state.bot_inbox.stop_listening(bot);
    state.bot_commands.forget(bot);
    if let Err(error) = state.bot_addresses.forget_bot(bot) {
        tracing::warn!(%error, bot, "the address of a bot that is off is still in bot_addresses.json; it is dead");
    }
}

/// The first key of an account that was made a moment ago to be a bot. An account
/// whose key could not be saved is taken back: otherwise it would keep the name,
/// and count as a person nobody can sign in as.
pub(super) async fn first_key(state: &AppState, bot: u64) -> Result<(String, crate::bot_registry::BotRecord)> {
    match state.bot_registry.create(bot).await {
        Ok(made) => Ok(made),
        Err(error) => {
            tracing::error!(%error, bot, "the key of a new bot could not be saved");
            take_back(state, bot).await;
            Err(AppError::ServiceUnavailable("The bot was not made, because its key could not be saved. The server log says why (often the disk is full). Then try again".into()))
        }
    }
}

/// Remove a bot account that was made a moment ago and has written nothing.
pub(super) async fn take_back(state: &AppState, bot: u64) {
    if let Err(error) = state.wdb.delete_user(bot).await {
        tracing::error!(%error, bot, "a bot account that was not finished could not be taken back; it keeps its name and nobody has a key for it");
    }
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
            // With its key the owner could write as the member's AI, and a
            // switched-off one would be on again.
            match state.member_ais.of(req.bot_user_id) {
                Ok(None) => {}
                Ok(Some(_)) => return Err(AppError::Conflict("This AI belongs to a member: nobody gets a key for it. If it was retired or switched off, approve a new request instead".into())),
                Err(_) => return Err(AppError::ServiceUnavailable(crate::member_ai::STAFF_UNREADABLE.into())),
            }
            // The request file is lost, but somebody signed it in as their own.
            if super::member_ai_connect::was_signed_in_by_a_keeper(&state, req.bot_user_id).await {
                return Err(AppError::Conflict("A member signed this AI in as their own, but bot_requests.json does not name it: put back the right copy of that file. Nobody gets a key for it".into()));
            }
            if state.bot_addresses.of_bot(req.bot_user_id)?.is_some() {
                return Err(AppError::Conflict("This is an address that posts: it has no key. Make a new address instead".into()));
            }
            let bot_token = state
                .bot_registry
                .rotate(req.bot_user_id)
                .await?
                .ok_or_else(|| AppError::NotFound(format!("Bot {} not found", req.bot_user_id)))?;
            state.bot_inbox.stop_listening(req.bot_user_id);
            Ok(Json(BotRotateResponse {
                bot_user_id: req.bot_user_id,
                bot_token,
            }))
        })
        .await;
    if result.is_ok() {
        state.bot_policy.record(AuditEvent::new(bot_user_id, "token_rotated").actor(actor)).await;
        // A bot that was switched off is on again.
        crate::socketio::announce_account(&state, bot_user_id as i64).await;
    }
    result
}

/// GET /api/bot/keys-after-handover: for a new owner, the bots whose key the
/// former owner may still have (`crate::owner_handover`). Empty otherwise.
async fn handle_keys_after_handover(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    Ok(Json(json!({ "bots": crate::owner_handover::old_keys(&state, auth.user_id).await? })))
}

/// POST /api/bot/keys-after-handover/known: the owner knows, and is not told again.
async fn handle_keys_known(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    let actor = auth.user_id;
    state.owner_bot_operation(auth, move |state| async move {
        state.owner_handover.known(actor).map_err(|error| match error {
            crate::sidecar_store::SidecarError::Unreadable(_) => AppError::ServiceUnavailable(crate::owner_handover::UNREADABLE.into()),
            crate::sidecar_store::SidecarError::NotSaved(_) => AppError::Internal("This could not be saved".into()),
        })?;
        Ok(Json(json!({ "known": true })))
    }).await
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
            forget_what_it_was(&state, req.bot_user_id);
            Ok(Json(
                json!({ "success": true, "botUserId": req.bot_user_id }),
            ))
        })
        .await;
    if result.is_ok() {
        state.bot_policy.record(AuditEvent::new(bot_user_id, "disabled").actor(actor)).await;
        super::ai_list::tell_gone(&state, bot_user_id).await;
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
    let mut channels: Vec<serde_json::Value> = Vec::with_capacity(ordinary.len());
    for channel in ordinary {
        channels.push(json!({
            "unprompted": unprompted.contains(&channel.channel_id),
            "rights": super::ai_list::rights_in(&state, query.bot_user_id, &channel).await?,
            "channelId": channel.channel_id,
            "name": channel.name,
            "kind": channel.channel_kind,
        }));
    }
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
        rooms.extend(if_open_to(state, bot, &channel).await?);
    }
    Ok(rooms)
}

/// One room of `rooms_open_to`, of which the bot is a member.
async fn if_open_to(state: &AppState, bot: i64, channel: &wabidb::domain::Channel) -> Result<Option<(String, String, String)>> {
    if crate::channel_access::is_conversation(channel.channel_kind) {
        return Ok(None);
    }
    match crate::channel_access::require_access(state, bot, &channel.channel_id).await {
        Ok(room) => {
            let kind = super::channels::channel_kind_to_type(room.channel_kind, room.asset_storage);
            Ok(Some((room.channel_id, room.name, kind)))
        }
        Err(AppError::Forbidden(_) | AppError::NotFound(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

/// A room as an AI is told of it: also that it can only read there, so that it does not try.
async fn own_room(state: &AppState, bot: i64, id: &str, name: &str, kind: &str) -> Result<serde_json::Value> {
    let mut room = json!({ "id": id, "name": name, "kind": kind });
    if crate::channel_access::mute_stops_writing(state, id, bot).await? {
        room["readOnly"] = json!(true);
    }
    Ok(room)
}

/// `own_room`, if the member can open it too.
async fn if_shared(state: &AppState, bot: i64, member: i64, (id, name, kind): (String, String, String)) -> Result<Option<serde_json::Value>> {
    match crate::channel_access::require_access(state, member, &id).await {
        Ok(_) => own_room(state, bot, &id, &name, &kind).await.map(Some),
        Err(AppError::Forbidden(_) | AppError::NotFound(_)) => Ok(None),
        Err(error) => Err(error),
    }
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
    for room in rooms {
        shared.extend(if_shared(state, bot, member, room).await?);
    }
    Ok(shared)
}

/// `rooms_shared_by` for a tool call.
pub(super) async fn rooms_shared_with(state: &AppState, bot: &AuthUser, member: &Member) -> Result<Vec<serde_json::Value>> {
    let rooms = rooms_shared_by(state, bot.user_id, member.id).await?;
    still_allowed(state, bot, member).await?;
    Ok(rooms)
}

/// The one room with this id out of `rooms_shared_with`, and no look at any other: an AI
/// that listens asks about a room every few seconds. `None` if it is not among them.
pub(super) async fn room_shared_with(state: &AppState, bot: &AuthUser, member: &Member, id: &str) -> Result<Option<serde_json::Value>> {
    let room = {
        let _membership = state.membership_gate.read().await;
        // Asked first, so a room the bot is not in takes as long as one that does not exist.
        let channel = match crate::channel_access::is_member(state, bot.user_id, id).await? {
            true => state.wdb.get_channel(id).await?,
            false => None,
        };
        let open = match channel {
            Some(channel) => if_open_to(state, bot.user_id, &channel).await?,
            None => None,
        };
        match open {
            Some(room) => if_shared(state, bot.user_id, member.id, room).await?,
            None => None,
        }
    };
    still_allowed(state, bot, member).await?;
    Ok(room)
}

/// The same questions for a tool call that needs to know of no room.
pub(super) async fn may_ask(state: &AppState, bot: &AuthUser, member: &Member) -> Result<()> {
    drop(state.membership_gate.read().await);
    still_allowed(state, bot, member).await
}

/// The bot's key must still be good and bots not paused, asked last as in
/// `handle_list_own_rooms`. The member must still be allowed after the wait for the gate.
async fn still_allowed(state: &AppState, bot: &AuthUser, member: &Member) -> Result<()> {
    member.require_allowed(state).await?;
    let _current = bot.admit_current(state).await?;
    Ok(())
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
    let mut rooms = Vec::new();
    for (id, name, kind) in rooms_open_to(&state, auth.user_id).await? {
        rooms.push(own_room(&state, auth.user_id, &id, &name, &kind).await?);
    }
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

/// A bot of the owner's and an address work only where a bot can: not for staff, whose rank no bot
/// has, not where a role is asked for that this one does not have, and not where nothing is kept.
/// `None`: an address that is not made yet.
pub(super) async fn refuse_where_no_bot_works(state: &AppState, bot: Option<u64>, channel: &wabidb::domain::Channel) -> Result<()> {
    let no = |closed: &str| Err(AppError::BadRequest(format!("Bots and addresses cannot work in {closed}. Pick another channel")));
    let only_posts = bot.is_none_or(|bot| state.bot_addresses.is_address(bot));
    // Who opens a voice room has to get into the voice rooms around it too (`channel_role_allows`).
    let around = match channel.channel_kind {
        wabidb::domain::ChannelKind::Voice => crate::ai_spaces::voice_parents(state, channel).await
            .map_err(|error| AppError::Internal(format!("voice rooms around {}: {error}", channel.channel_id)))?,
        _ => Vec::new(),
    };
    for room in std::iter::once(&channel.channel_id).chain(&around) {
        if matches!(super::server_center::channel_min_role(state, room).await.as_deref(), Some("moderator" | "admin")) {
            return no("a staff channel");
        }
        if !super::server_center::channel_community_role_allows(state, bot.map_or(0, |bot| bot as i64), room).await {
            return no("a channel that asks for a role they do not have");
        }
    }
    if only_posts && !around.is_empty() {
        return Err(AppError::BadRequest("An address cannot post in a voice room inside another one, because it is in one channel only. Pick another channel".into()));
    }
    // A Project keeps its cards, its wiki and its files when its chat is Live. An address has only the chat.
    let kind = super::channels::channel_kind_to_type(channel.channel_kind, channel.asset_storage);
    if super::channels::has_chat(&kind) && (only_posts || !matches!(kind.as_str(), "planning" | "lore"))
        && super::channels::is_live(state, &channel.channel_id).await {
        return no("a Live channel, because nothing said there is kept");
    }
    Ok(())
}

/// Take a bot out of a community room; false when it was not in it. A later grant
/// starts trigger-only again. Call it under the writer of the membership gate.
pub(super) async fn take_out(state: &Arc<AppState>, bot: u64, channel_id: &str) -> Result<bool> {
    let member = crate::channel_access::is_member(state, bot as i64, channel_id).await?;
    if member {
        state.wdb.remove_channel_member(channel_id, bot).await?;
        crate::socketio::announce_hidden_after_loss(state, vec![channel_id.to_owned()], Some(bot as i64), Default::default());
    }
    state.bot_policy.set_unprompted(bot, channel_id, false).await
        .map_err(|error| AppError::Internal(format!("bot post policy: {error}")))?;
    super::server_center::forget_announcement_ai(state, bot, channel_id).await
        .map_err(|error| AppError::Internal(format!("announcement AI list: {error}")))?;
    Ok(member)
}

/// The community room with this id, for a change of what a bot may do in it.
pub(super) async fn community_room(state: &AppState, channel_id: &str) -> Result<wabidb::domain::Channel> {
    let refused = || AppError::BadRequest("Bots cannot be granted DMs or groups; their members decide who joins".into());
    match state.wdb.get_channel(channel_id).await? {
        Some(channel) if crate::channel_access::is_conversation(channel.channel_kind) => Err(refused()),
        Some(channel) => Ok(channel),
        // DM ids are deterministic: a missing one answers like an existing
        // DM, so bot settings cannot tell the owner who has a DM with whom.
        None if channel_id.starts_with("dm-") => Err(refused()),
        None => Err(AppError::NotFound("Channel not found".into())),
    }
}

/// Why the owner cannot let this bot into this room, or give it more there.
pub(super) async fn refuse_new_grant(state: &AppState, bot: u64, channel: &wabidb::domain::Channel) -> Result<()> {
    refuse_human_space(state, channel).await?;
    if state.bot_addresses.of_bot(bot)?.is_some_and(|address| address.channel_id != channel.channel_id) {
        return Err(AppError::Conflict("An address posts in one channel only. Make another address for this one".into()));
    }
    match state.member_ais.of(bot) {
        Ok(Some(ai)) if ai.retired => Err(AppError::Conflict("This AI was retired; approve a new request instead".into())),
        Ok(Some(_)) => Ok(()),
        Ok(None) if state.ai_connections.speaks_as(bot as i64).await => Ok(()),
        Ok(None) => refuse_where_no_bot_works(state, Some(bot), channel).await,
        Err(_) => Err(AppError::ServiceUnavailable(crate::member_ai::STAFF_UNREADABLE.into())),
    }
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
    // Checked before the Project kind, so both routes refuse a DM alike.
    let channel = community_room(&state, &req.channel_id).await?;
    if projects_only && !matches!(channel.channel_kind, wabidb::domain::ChannelKind::Planning | wabidb::domain::ChannelKind::Lore) {
        return Err(AppError::BadRequest("Bot project access requires a Planning or Project channel".into()));
    }
    // Placing an AI account in a human space would promise access it does not
    // get. Taking one out always works.
    if req.allow {
        refuse_new_grant(&state, req.bot_user_id, &channel).await?;
    }
    let member = crate::channel_access::is_member(&state, req.bot_user_id as i64, &req.channel_id).await?;
    if req.allow && !member {
        // As this route has always let a bot in, whatever held for it there before. It
        // does not pick who posts announcements.
        let rights = match channel.channel_kind {
            wabidb::domain::ChannelKind::Announcement => super::ai_list::Rights::Read,
            _ => super::ai_list::Rights::Answer,
        };
        super::ai_list::give_rights(&state, actor, req.bot_user_id, &channel, rights).await?;
    } else if !req.allow {
        take_out(&state, req.bot_user_id, &req.channel_id).await?;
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
        if any { Ok(()) } else { Err(AppError::BadRequest("No AI is connected to this server yet. Connect one under Server Center > AI and bots.".into())) }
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

/// GET /api/bot/list — owner-only: every bot of the server by name, and whether it
/// is switched off (its key opens nothing, but its account and its log stay).
async fn handle_list_bots(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    let off = state.bot_registry.switched_off().await;
    let mut bots = Vec::new();
    for id in state.bot_registry.ids() {
        let name = state.wdb.get_user(id).await?.map(|user| user.username);
        bots.push(json!({ "botUserId": id, "username": name, "switchedOff": off.contains(&id) }));
    }
    Ok(Json(json!({ "bots": bots })))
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MayAnswerQuery {
    channel_id: String,
    reply_to: String,
}

/// GET /api/bot/may-answer — whether this bot could answer a message now.
async fn handle_may_answer(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    axum::extract::Query(query): axum::extract::Query<MayAnswerQuery>,
) -> Result<Json<serde_json::Value>> {
    let reason = may_answer(&state, &auth, &query.channel_id, &query.reply_to, None).await?;
    Ok(Json(json!({ "allowed": reason.is_none(), "reason": reason })))
}

/// Why `post_as_bot` would refuse an answer to this message now, or `None`. The
/// same checks in the same order, but nothing is taken, counted or logged, and
/// people's messages do not wait for it. The text of the answer is not known
/// here, so a word filter can still stop it.
pub(super) async fn may_answer(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    reply_to: &str,
    member: Option<Member>,
) -> Result<Option<String>> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/may-answer".into()));
    }
    if !state.bot_conversations.may_check(auth.user_id as u64, crate::bot_policy::now_micros()) {
        return Err(AppError::TooManyRequests("Too many checks; wait a minute".into()));
    }
    may_answer_now(state, auth, channel_id, reply_to, member).await
}

/// The same without counting it as a check of the AI: for what Wabi itself wants to know.
pub(super) async fn may_answer_now(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    reply_to: &str,
    member: Option<Member>,
) -> Result<Option<String>> {
    let _membership = state.membership_gate.clone().read_owned().await;
    let answer = Answer { channel_id, reply_to: Some(reply_to), text: None };
    match authorize_bot_post(state, auth, answer, member).await {
        Ok(_) => Ok(None),
        Err(
            AppError::Forbidden(why) | AppError::Restricted { message: why, .. }
            | AppError::BadRequest(why) | AppError::NotFound(why) | AppError::Conflict(why),
        ) => Ok(Some(why)),
        Err(error) => Err(error),
    }
}

/// Whether the message of another bot may wake this one (`crate::bot_inbox`): only where it
/// could answer, and only while the owner's limits for AIs that answer each other leave
/// room. That holds also for a bot that may post unasked, whose answers have no limit: two
/// programs of that kind would go on for ever.
pub(crate) async fn may_be_called_by_a_bot(state: &AppState, auth: &AuthUser, channel: &wabidb::domain::Channel, message: &str) -> Result<bool> {
    let (bot, room) = (auth.user_id as u64, channel.channel_id.as_str());
    if may_answer_now(state, auth, room, message, None).await?.is_some() {
        return Ok(false);
    }
    if !state.bot_policy.allows_unprompted(bot, room).await {
        return Ok(true); // That answer has counted them already.
    }
    let Ok((limits, floor, _)) = ai_talk(state, bot, channel, message, state.ai_talk_policy().await).await? else { return Ok(false) };
    let now = crate::bot_policy::now_micros();
    Ok(state.bot_conversations.look(bot, room, Call::Ai { message, at: now, limits, floor: &floor }, now).is_ok())
}

/// The private chat of an AI with the member whose sign-in it works with
/// (`ai_private_chat`). Never true for a bot that posts with its own key.
fn in_own_chat(bot: u64, channel_id: &str, member: Option<Member>) -> bool {
    member.is_some_and(|member| channel_id == super::ai_private_chat::chat_id(member.id, bot as i64))
}

/// `handle_send_message`, also for an AI invite: then `member` is the person
/// whose sign-in the AI works with. The post needs their right to write there
/// as well, checked under the same lock, and the bot log names them.
///
/// It runs as its own task: a caller that hangs up while the message is being
/// stored must not get its place in the conversation back.
pub(super) async fn post_as_bot(
    state: Arc<AppState>,
    auth: AuthUser,
    req: BotSendMessageRequest,
    member: Option<Member>,
) -> Result<Json<BotSendMessageResponse>> {
    tokio::spawn(store_bot_post(state, auth, req, member))
        .await
        .map_err(|error| AppError::Internal(format!("bot post task failed: {error}")))?
}

async fn store_bot_post(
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

    // A large file takes a while, and everybody's messages wait for the locks below. What is
    // wrong with one is told after the questions about the room.
    let sealed = match member {
        Some(member) => super::upload::seal_prepared(&state, &auth, member.id, &req.prepared_files).await,
        None => Ok(()),
    };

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
    let answer = Answer { channel_id: &req.channel_id, reply_to: req.reply_to.as_deref(), text: Some(&req.content) };
    let admitted = async {
        // Before the post's own locks: whoever waits for a file holds none of them.
        let held_files = hold_files(&state, &auth, answer, member, &req.prepared_files, sealed).await?;
        let admitted = authorize_bot_post(&state, &auth, answer, member).await?;
        crate::writing_limits::admit_message(&state, auth.user_id, req.content.len()).await?;
        // After everything that says no to the message itself, or the file of a refused one would
        // stay where files are served from. Before the turn, which the room's other messages wait for.
        held_files.finish(&state).await?;
        // Held until the people in the room have been told, as a person's message
        // does: a DM deleted at this moment is deleted after they were, not between.
        let turn = crate::channel_access::message_turn(&state, &req.channel_id).await;
        require_still_welcome(&state, &auth, &req.channel_id, member).await?;
        Ok::<_, AppError>((admitted, turn, held_files))
    };
    let (Admitted { credential, retention: retention_guard, place, flag }, turn, held_files) = match admitted.await {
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
    let files = held_files.records();
    let created_at_micros = state.wdb.now_in(&req.channel_id);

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
        .send_message(&req.channel_id, sender_id, &req.content, is_spoiler, &files)
        .await?;
    // Before the lock goes, so that the next post sees this one counted.
    if let Some(place) = place {
        place.posted(&message_id);
    }
    drop(retention_guard);
    drop(credential);
    // Now they belong to this message; until here a post that failed could try again.
    held_files.forget(&state).await;
    drop(membership);

    let posted = by_member(
        AuditEvent::new(sender_id, "post")
            .channel(&req.channel_id)
            .message(&message_id)
            .reply_to(req.reply_to.as_deref()),
    );
    let mut message_view = json!({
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
    if state.bot_addresses.links_stay_plain(sender_id) {
        message_view["plainLinks"] = json!(true);
    }
    if !files.is_empty() {
        message_view["type"] = json!("file");
        let views = files.iter().map(|file| crate::message_content::file_view(&file.file_url, &file.file_name, file.file_size)).collect();
        crate::message_content::show_files(&mut message_view, views);
    }

    // As for a person's private message: every device of the member hears it,
    // also with the chat closed, and their phone is woken with the AI's name and
    // no text. No webhook gets a private chat.
    if let Some(member) = member.filter(|_| in_own_chat(sender_id, &req.channel_id, member)) {
        if let Some(io) = state.socket_io() {
            let _ = io.to(format!("user-{}", member.id)).emit("message", &json!({ "channelId": &req.channel_id, "message": message_view })).await;
        }
        drop(turn);
        state.bot_policy.record(posted).await;
        report_flag(&state, flag, &req.channel_id, &message_id, sender_id, &sender_username).await?;
        super::push::spawn_notify(state.clone(), member.id, super::push::PushKind::DirectMessage, sender_username.clone(), req.channel_id.clone());
        return Ok(Json(BotSendMessageResponse {
            message_id,
            channel_id: req.channel_id,
            content: req.content,
            username: sender_username,
            is_bot: true,
        }));
    }

    // An answer by an AI wakes the devices of members who switched this room
    // on, exactly as a message by a person does.
    crate::socketio::spawn_channel_push(
        state.clone(), req.channel_id.clone(), auth.user_id, sender_username.clone(),
    );

    // Broadcast to all connected socket clients in the channel.
    let msg_payload = json!({
        "channelId": &req.channel_id,
        "message": message_view,
    });
    if let Some(io) = state.socket_io() {
        let _ = io.to(req.channel_id.clone()).emit("message", &msg_payload).await;
    }
    drop(turn);
    state.bot_policy.record(posted).await;
    report_flag(&state, flag, &req.channel_id, &message_id, sender_id, &sender_username).await?;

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
    crate::bot_inbox::heard_later(&state, &req.channel_id, &message_id);

    Ok(Json(BotSendMessageResponse {
        message_id,
        channel_id: req.channel_id,
        content: req.content,
        username: sender_username,
        is_bot: true,
    }))
}

/// The files of a post, still where they wait. The post is asked about first, all but its
/// text. Hold what comes back until the message is stored: another post with the same files
/// waits for it, and then finds none.
///
/// The AI's key is not held here: a post that has its files still waits for the key,
/// so one that waits for files must not have it. The caller's membership reader is
/// held, and may be: nobody who has an upload asks for that gate, this function neither.
async fn hold_files(
    state: &AppState,
    auth: &AuthUser,
    answer: Answer<'_>,
    member: Option<Member>,
    wanted: &[String],
    sealed: Result<()>,
) -> Result<super::upload::HeldFiles> {
    let Some(member) = member.filter(|_| !wanted.is_empty()) else { return Ok(Default::default()) };
    drop(authorize_bot_post(state, auth, Answer { text: None, ..answer }, Some(member)).await?);
    sealed?;
    // In the private chat of an AI with the person it works for, a file is part of what it says to
    // them. The switch is about bots that work in a chat of other people.
    if !in_own_chat(auth.user_id as u64, answer.channel_id, Some(member)) {
        super::conversation_bots::require_write(state, auth.user_id, answer.channel_id, "file_upload").await?;
    }
    super::upload::hold_prepared(state, auth, member.id, answer.channel_id, wanted).await
}

/// The report a flagging word filter opens for a stored bot post. Call it with
/// every lock given back.
async fn report_flag(state: &AppState, flag: Option<SafetyRule>, channel_id: &str, message_id: &str, bot: u64, name: &str) -> Result<()> {
    let Some(rule) = flag else { return Ok(()) };
    super::server_center::record_safety_flag(state, channel_id, message_id, bot as i64, name, &rule).await
        .map_err(|error| AppError::Internal(format!("Message {message_id} was saved, but its safety flag could not be recorded: {error}")))
}

/// A member's AI does not say what the server's word filters stop the member
/// from saying. The text is only refused: neither the member nor the bot, which
/// works for other members too, is timed out or banned for words an AI chose. A
/// filter that only flags is the answer: the post is stored and reported.
/// The owner is not filtered in chat either.
///
/// The member's private chat with their AI counts as private: filters stay out of
/// it unless the owner switched them on for private chats.
async fn require_unfiltered(state: &AppState, member: i64, content: &str, private: bool) -> Result<Option<SafetyRule>> {
    if state.is_owner(member).await
        || super::server_center::safety_treatment(state, member, true).await == super::server_center::SafetyTreatment::Skip
    {
        return Ok(None);
    }
    let rule = super::server_center::evaluate_safety_rules(state, content, private)
        .await
        .map_err(|error| AppError::Internal(format!("Safety policy is unreadable; bot post refused: {error}")))?;
    match rule {
        Some(rule) if !matches!(rule.action, SafetyAction::Flag) => Err(stopped_by(rule)),
        flag => Ok(flag),
    }
}

/// What a bot hears when a word filter stops its post, in the words a member would
/// get (`messages::send_message`): the name of a rule may be a note for staff.
fn stopped_by(rule: SafetyRule) -> AppError {
    AppError::Forbidden(match rule.reason {
        Some(reason) if !matches!(rule.action, SafetyAction::Delete) => reason,
        None if !matches!(rule.action, SafetyAction::Delete) => format!("Safety rule: {}", rule.name),
        _ => format!("Message blocked by server safety rule: {}", rule.name),
    })
}

/// The word filters for a bot that posts with its own key, whoever made the bot.
/// Gives back the rule of a post that is only flagged. Any other rule refuses the
/// post and opens a report. None times the bot out or bans it: anybody can get a
/// bot to repeat a word, and that would shut it out for everybody.
///
/// Call it before the bot's credential is held: a report is saved to disk. A room
/// the server cannot read is never looked at.
async fn apply_bot_word_filters(state: &AppState, channel: &wabidb::domain::Channel, bot: &AuthUser, content: &str) -> Result<Option<SafetyRule>> {
    let room = channel.channel_id.as_str();
    if super::e2ee::room_blocks_server_content(&state.config.data_dir, room)
        .map_err(|error| AppError::Internal(format!("Encryption state could not be checked; bot post refused: {error}")))?
    {
        return Ok(None);
    }
    let private = crate::channel_access::is_conversation(channel.channel_kind);
    let rule = super::server_center::evaluate_safety_rules(state, content, private)
        .await
        .map_err(|error| AppError::Internal(format!("Safety policy is unreadable; bot post refused: {error}")))?;
    let rule = match rule {
        Some(rule) if !matches!(rule.action, SafetyAction::Flag) => rule,
        flag => return Ok(flag),
    };
    super::server_center::record_refused_bot_post(state, room, bot.user_id, &bot.username, &rule).await
        .map_err(|error| AppError::Internal(format!("Bot post refused by a safety rule, but its report could not be saved: {error}")))?;
    Err(stopped_by(rule))
}

/// A post as `authorize_bot_post` looks at it. `text` is `None` for a bot that
/// only asks whether it may answer.
#[derive(Clone, Copy)]
struct Answer<'a> {
    channel_id: &'a str,
    reply_to: Option<&'a str>,
    text: Option<&'a str>,
}

/// A member's AI is told about the bot, not about the member.
fn about_the_bot(error: AppError) -> AppError {
    match error {
        AppError::Restricted { code, message, until } => {
            AppError::Restricted { code, message: message.replacen("You are", "Bot is", 1), until }
        }
        other => other,
    }
}

fn busy() -> AppError {
    AppError::ServiceUnavailable("The server is busy; try again in a moment".into())
}

/// What staff or the member can have taken away while the post waited for the room's other
/// messages.
async fn require_still_welcome(state: &AppState, auth: &AuthUser, channel_id: &str, member: Option<Member>) -> Result<()> {
    if let Some(member) = member {
        let mut allowed = member.try_require_allowed(state).await;
        // Whoever signs out at this moment may be waiting for a lock that this post holds, so it
        // does not wait for them for long.
        for _ in 0..20 {
            if allowed.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            allowed = member.try_require_allowed(state).await;
        }
        allowed.unwrap_or_else(|| Err(busy()))?;
        if member.keeps.is_none() {
            let channel = crate::channel_access::require_participation_but_rules(state, member.id, channel_id).await?;
            crate::channel_access::require_announcement_poster(state, member.id, channel.channel_kind).await?;
        }
    }
    let channel = crate::channel_access::require_participation_but_rules(state, auth.user_id, channel_id).await.map_err(about_the_bot)?;
    crate::channel_access::require_bot_poster(state, auth, &channel).await
}

/// What a post holds until it is stored. The last three are `None` for a question.
struct Admitted<'a> {
    credential: crate::auth_extractor::CurrentAuthorizationGuard,
    retention: Option<tokio::sync::RwLockReadGuard<'a, ()>>,
    place: Option<Place<'a>>,
    /// A word filter that lets the post through and reports it.
    flag: Option<SafetyRule>,
}

/// The retention lock, and behind it the member's sign-in checked and the bot's key held.
/// See `authorize_bot_post` for why neither is waited for under the lock.
async fn lock_and_credential<'a>(
    state: &'a AppState,
    auth: &AuthUser,
    member: Option<Member>,
) -> Result<(tokio::sync::RwLockReadGuard<'a, ()>, crate::auth_extractor::CurrentAuthorizationGuard)> {
    // Each turn waits for a change to end, so many are only needed while keys or
    // sign-ins change without a pause.
    for _ in 0..200 {
        let retention = state.retention_policy_lock.read().await;
        let signed_in = match member {
            Some(member) => member.try_require_allowed(state).await.transpose()?,
            None => Some(()),
        };
        if signed_in.is_some() {
            if let Some(credential) = auth.try_admit_current_bot(state).await.transpose()? {
                return Ok((retention, credential));
            }
        }
        drop(retention);
        if let Some(member) = member {
            member.require_allowed(state).await?;
        }
        drop(auth.admit_current(state).await?);
    }
    Err(busy())
}

/// Every check a bot post must pass before it is stored: channel access,
/// moderation, the current credential, encryption, retention mode, and the
/// trigger rule. Call under the membership gate. On success the caller holds
/// the returned credential and retention guards until the commit. Retention
/// is taken before the credential, so a rotation or disable never waits on a
/// post that is itself waiting for retention. Everybody else holds a sign-in or
/// a key when they come to the retention lock. So whoever has that lock never
/// waits for one of those: it is tried, and when somebody is changing it, the
/// lock is let go and all of this begins again (`lock_and_credential`). Once the credential is held,
/// nothing here may take the bot registry lock again (`admit_current`,
/// `BotRegistry::authenticate`): that reader would wait for ever behind a
/// rotation or disable queued on the held one. `is_bot`, and the role checks
/// that use it, do not take that lock.
///
/// A question (`text: None`) meets the same checks, but takes no place and not
/// the retention lock, which people's messages wait for.
async fn authorize_bot_post<'a>(
    state: &'a AppState,
    auth: &AuthUser,
    answer: Answer<'_>,
    member: Option<Member>,
) -> Result<Admitted<'a>> {
    let channel_id = answer.channel_id;
    if let Some((code, message)) = answer.text.and_then(crate::message_content::text_refusal) {
        return Err(AppError::TooMuch { status: StatusCode::BAD_REQUEST, code, message });
    }
    let own_chat = in_own_chat(auth.user_id as u64, channel_id, member);
    let mut flag = None;
    // A member's own AI is asked about as a bot with its own key: its keeper is part
    // of every check of it, and no rank of theirs lifts a word filter.
    let person = member.filter(|member| member.keeps.is_none());
    if let Some(member) = person {
        crate::channel_access::require_chat_participation(state, member.id, channel_id).await?;
        if let Some(text) = answer.text {
            flag = require_unfiltered(state, member.id, text, own_chat).await?;
        }
    }
    let channel = crate::channel_access::require_participation(state, auth.user_id, channel_id).await.map_err(about_the_bot)?;
    // Answer 14: bots hold no staff rank, so in an Announcement channel only an AI
    // picked for it posts. The member it posts for needs a rank of their own (above).
    crate::channel_access::require_bot_poster(state, auth, &channel).await?;
    if let (None, Some(text)) = (person, answer.text) {
        flag = apply_bot_word_filters(state, &channel, auth, text).await?;
    }
    // Nobody calls the AI there, so no call limits how often it posts.
    if answer.text.is_some() && channel.channel_kind == wabidb::domain::ChannelKind::Announcement {
        crate::bot_surface_limits::admit_write(state, auth, channel_id).await?;
    }
    // Read before the retention lock: these may read files and many messages.
    let hidden_before = crate::ai_spaces::hidden_before(state, &channel).await;
    let policy = state.ai_talk_policy().await;
    let ai_talk = match answer.reply_to {
        Some(message) if !own_chat => ai_talk(state, auth.user_id as u64, &channel, message, policy).await?,
        _ => Err(ONLY_A_PERSON),
    };
    let (retention, credential) = match answer.text {
        Some(_) => {
            let (retention, credential) = lock_and_credential(state, auth, member).await?;
            (Some(retention), credential)
        }
        None => {
            if let Some(member) = member {
                member.require_allowed(state).await?;
            }
            (None, auth.admit_current(state).await?)
        }
    };
    // After the last long wait.
    if let Some(member) = person {
        crate::channel_access::require_unrestricted(state, member.id, channel_id).await?;
    }
    crate::channel_access::require_unrestricted(state, auth.user_id, channel_id).await.map_err(about_the_bot)?;
    crate::api::e2ee::require_bot_post_allowed(state, channel_id).await?;
    if super::channels::is_live(state, channel_id).await {
        return Err(AppError::BadRequest(
            "Bot sends are unavailable in Live rooms because this endpoint stores messages".into(),
        ));
    }
    let bot = auth.user_id as u64;
    let call = if own_chat {
        Call::None
    } else {
        require_trigger(state, &credential, bot, &channel, answer.reply_to, hidden_before, policy.limits, &ai_talk, person.map(|person| person.id as u64)).await?
    };
    let now = crate::bot_policy::now_micros();
    let refuse = |why: &str| AppError::Forbidden(why.into());
    let place = match answer.text {
        Some(_) => Some(state.bot_conversations.take(bot, channel_id, call, now).map_err(refuse)?),
        None => {
            state.bot_conversations.look(bot, channel_id, call, now).map_err(refuse)?;
            None
        }
    };
    // Checked again when the message is stored; asked here so that a question
    // gets the same answer.
    match state.wdb.require_local_room_owner(channel_id, "send_message") {
        Ok(()) => {}
        Err(wabidb::error::WabiError::Validation { .. }) => {
            return Err(AppError::Conflict("This room is assigned to another node and cannot accept a write here".into()));
        }
        Err(error) => return Err(AppError::Wdb(error)),
    }
    Ok(Admitted { credential, retention, place, flag })
}

const ONLY_A_PERSON: &str = "Only a person's message can trigger a bot post";
/// The short list (`ai_short`) says this in other words: there it has no `replyTo`.
pub(super) const ONLY_WHEN_CALLED: &str = "Bot posts must reply (replyTo) to a recent message that @-mentions the bot";
const NOT_MARKED: &str = "Only a person's message can trigger a bot post here: AIs answer each other only in a room that is marked as an AI space";
const SWITCHED_OFF: &str = "Only a person's message can trigger a bot post: the server owner has turned off that AIs answer each other";

/// What an answer to an AI's message is held to, or why no AI's message may be
/// answered here.
/// Last: whether the owner lets members' AIs call their own.
type AiTalk = std::result::Result<(Limits, Floor, bool), &'static str>;

/// Whether AIs may answer each other in this room, and what its latest messages
/// say about whose turn it is. Reads files and up to a hundred messages with
/// their authors, so call it before the retention lock. A message of a person
/// needs none of that.
async fn ai_talk(state: &AppState, bot: u64, channel: &wabidb::domain::Channel, message: &str, policy: AiTalkPolicy) -> Result<AiTalk> {
    const READ: usize = 100;
    let Some(call) = state.wdb.get_message_typed(message).await?.filter(|found| found.channel_id == channel.channel_id) else {
        return Ok(Err(ONLY_A_PERSON));
    };
    if !state.bot_registry.is_bot(call.author_user_id).await || crate::channel_access::is_conversation(channel.channel_kind) {
        return Ok(Err(ONLY_A_PERSON));
    }
    if !crate::ai_spaces::is_marked_ai_space(state, channel) {
        return Ok(Err(NOT_MARKED));
    }
    // One switch for all AIs. Whose may call whose is asked in `require_trigger`.
    let AiTalkPolicy { on, members_call_owners, limits } = policy;
    if !on {
        return Ok(Err(SWITCHED_OFF));
    }
    // Reading the room is the costly part. A bot that tries again and again what
    // is refused anyway does not cause it: the later checks say why, and with an
    // unknown floor nothing gets past them.
    let now = crate::bot_policy::now_micros();
    let at = call.created_at_micros;
    let calls = !call.is_deleted
        && now - at <= crate::bot_policy::TRIGGER_MAX_AGE_MICROS
        && state.wdb.get_user(bot).await?.is_some_and(|bot| crate::bot_inbox::calls(state, &bot, &call.content));
    let first = Call::Ai { message, at, limits, floor: &Floor::default() };
    if !calls || !matches!(state.bot_conversations.look(bot, &channel.channel_id, first, now), Ok(()) | Err(crate::bot_conversation::WAIT_FOR_PERSON)) {
        return Ok(Ok((limits, Floor::unknown(), members_call_owners)));
    }
    let posts_so_far = state.bot_conversations.posts_so_far(&channel.channel_id);
    let messages = state.wdb.latest_messages(&channel.channel_id, READ, |message| (message.author_user_id, message.created_at_micros)).await?;
    let (mut people, mut bots) = (HashSet::new(), HashSet::new());
    for author in messages.iter().map(|(author, _)| *author).collect::<HashSet<_>>() {
        if state.bot_registry.is_bot(author).await {
            bots.insert(author);
        } else if state.wdb.get_user(author).await?.is_some_and(|user| !crate::guest_departure::is_guest_row(&user)) {
            people.insert(author);
        }
    }
    Ok(Ok((limits, crate::bot_conversation::floor(posts_so_far, &messages, READ, &people, &bots), members_call_owners)))
}

/// A bot may post only in reply to a recent message, in the same channel, that
/// @-mentions the bot, unless the owner allowed unprompted posts for this bot in
/// this channel. Text the bot read in one channel therefore cannot make it post
/// anywhere it was not called. An Announcement channel has the exception for every AI
/// that may post there at all: `authorize_bot_post` has asked whether it was picked.
/// With the exception a post needs no call, but a
/// message it names must still be one of this channel. A DM or group never takes
/// the exception, even one stored before the route refused it there. The one
/// private chat that takes posts without a call is that of an AI with the member
/// it works for, which does not come here.
///
/// After a call, the same person's next messages count too
/// (`bot_policy::follows_a_call`); an AI has to call each time.
///
/// A registered member's message is a call. A guest's never is, nor is one
/// whose author is gone or cannot write in the room any more; a bot with the exception could still answer a guest by
/// posting without `replyTo`. Another bot's message is a call only where
/// `ai_talk` says so.
#[allow(clippy::too_many_arguments)]
async fn require_trigger<'a>(
    state: &AppState,
    credential: &crate::auth_extractor::CurrentAuthorizationGuard,
    bot_user_id: u64,
    channel: &wabidb::domain::Channel,
    reply_to: Option<&'a str>,
    hidden_before: Option<i64>,
    limits: Limits,
    ai_talk: &'a AiTalk,
    invited: Option<u64>,
) -> Result<Call<'a>> {
    let channel_id = channel.channel_id.as_str();
    let unprompted = channel.channel_kind == wabidb::domain::ChannelKind::Announcement
        || (!crate::channel_access::is_conversation(channel.channel_kind)
            && state.bot_policy.allows_unprompted(bot_user_id, channel_id).await);
    let refuse = |reason: &str| Err(AppError::Forbidden(reason.into()));
    let Some(reply_to) = reply_to.filter(|id| !id.is_empty()) else {
        if unprompted {
            return Ok(Call::None);
        }
        return refuse(ONLY_WHEN_CALLED);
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
    let by_bot = credential.is_bot_user(state, trigger.author_user_id).await;
    let by_invite = by_bot && state.ai_connections.speaks_as(trigger.author_user_id as i64).await;
    // Also with the exception: it is for posts that nobody called for, not for
    // answers that somebody else's AI would pay for.
    let not_theirs = crate::member_ai_wake::refusal(state, bot_user_id, trigger.author_user_id, by_bot, by_invite, matches!(ai_talk, Ok((.., true))), invited);
    if unprompted {
        if let Some(why) = not_theirs {
            // Where AIs do not answer each other at all, that is the reason, not a switch.
            return refuse(match ai_talk {
                Err(first) if why == crate::member_ai_wake::NOT_THE_OWNERS => first,
                _ => why,
            });
        }
        // Nor may a guest use up what a member pays for, or an author who is gone.
        if !by_bot && !matches!(state.member_ais.of(bot_user_id), Ok(None)) {
            let author = state.wdb.get_user(trigger.author_user_id).await?;
            if author.is_none_or(|author| crate::guest_departure::is_guest_row(&author)) {
                return refuse("A guest's message cannot call a bot");
            }
        }
        // Somebody pays for this one. The server's own may still name such a message, as
        // a moderation bot does: nobody called for that post.
        if !matches!((state.member_ais.of(bot_user_id), state.bot_sponsors.marked(bot_user_id)), (Ok(None), Ok(None)))
            && crate::member_ai_wake::caller_is_out(state, bot_user_id, reply_to, trigger.author_user_id, by_bot, invited, channel_id).await?
        {
            return refuse(crate::member_ai_wake::CALLER_IS_OUT);
        }
        return Ok(if by_bot { Call::UnlimitedAnswerToAi(reply_to) } else { Call::None });
    }
    // Whoever has an address is unknown, so what they post is nobody's call.
    if trigger.author_user_id == bot_user_id || crate::bot_inbox::came_through_an_address(state, &trigger) {
        return refuse(ONLY_A_PERSON);
    }
    let limited = match (by_bot, ai_talk) {
        (false, _) => None,
        (true, Ok(limited)) => Some(limited),
        (true, Err(why)) => return refuse(why),
    };
    if !by_bot {
        match state.wdb.get_user(trigger.author_user_id).await? {
            None => return refuse("The trigger message's author no longer exists"),
            Some(author) if crate::guest_departure::is_guest_row(&author) => return refuse("A guest's message cannot call a bot"),
            Some(_) => {}
        }
    }
    if let Some(why) = not_theirs {
        return refuse(why);
    }
    if crate::member_ai_wake::caller_is_out(state, bot_user_id, reply_to, trigger.author_user_id, by_bot, invited, channel_id).await? {
        return refuse(crate::member_ai_wake::CALLER_IS_OUT);
    }
    let at = trigger.created_at_micros;
    if crate::bot_policy::now_micros() - at > crate::bot_policy::TRIGGER_MAX_AGE_MICROS {
        return refuse("The trigger message is too old (15 minute limit)");
    }
    let bot = state
        .wdb
        .get_user(bot_user_id)
        .await?
        .ok_or_else(|| AppError::Forbidden("Bot account is unavailable".into()))?;
    // With an @ or with one of its commands. Somebody else's command ends a conversation as an @ does.
    let calls = |text: &str| {
        use crate::bot_policy::Calls;
        if crate::bot_inbox::calls(state, &bot, text) {
            Calls::ThisBot
        } else if crate::bot_policy::calls_somebody(text) || state.bot_commands.is_one(text) {
            Calls::SomebodyElse
        } else {
            Calls::Nobody
        }
    };
    if calls(&trigger.content) != crate::bot_policy::Calls::ThisBot {
        if by_bot {
            return refuse("The trigger message does not @-mention this bot");
        }
        let mut said = state.wdb.latest_messages(channel_id, crate::bot_policy::FOLLOW_UP_LOOKBACK, |message| wabidb::domain::Message { files: Vec::new(), ..message }).await?;
        // Messages of one moment keep the order they were stored in.
        said.sort_by_key(|message| std::cmp::Reverse((message.created_at_micros, message.commit_seq)));
        let said = said
            .iter()
            .skip_while(|message| message.message_id != trigger.message_id)
            .filter(|message| message.author_user_id == trigger.author_user_id
                && !message.is_deleted
                && !crate::ai_spaces::is_hidden(hidden_before, message.created_at_micros))
            .map(|message| (message.created_at_micros, calls(&message.content)));
        if !crate::bot_policy::follows_a_call(said) {
            return refuse("The trigger message does not @-mention this bot, and does not follow a message by the same person that does (5 minutes at most between their messages)");
        }
    }
    Ok(match limited {
        None => Call::Person { message: reply_to, at, limits },
        Some((limits, floor, _)) => Call::Ai { message: reply_to, at, limits: *limits, floor },
    })
}

#[derive(Debug, Deserialize)]
pub(super) struct BotSendMessageRequest {
    channel_id: String,
    content: String,
    message_type: Option<String>,
    #[serde(default)]
    is_spoiler: bool,
    /// The message this post answers: a recent message in the same channel
    /// that @-mentions the bot.
    #[serde(default, alias = "replyTo")]
    reply_to: Option<String>,
    /// Uploads of `ai_files`. No request body can name any.
    #[serde(skip)]
    prepared_files: Vec<String>,
}

impl BotSendMessageRequest {
    pub(super) fn unasked(channel_id: String, content: String) -> Self {
        Self { channel_id, content, message_type: None, is_spoiler: false, reply_to: None, prepared_files: Vec::new() }
    }

    /// The `text` and `files` of a tool, for this chat.
    pub(super) fn from_an_ai(channel_id: String, args: &serde_json::Value, reply_to: Option<String>) -> Self {
        Self {
            channel_id,
            content: args["text"].as_str().unwrap_or_default().to_owned(),
            message_type: None,
            is_spoiler: false,
            reply_to,
            prepared_files: super::ai_files::named(args),
        }
    }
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboxQuery {
    after: Option<String>,
    #[serde(default)]
    wait: Option<u64>,
}

async fn handle_inbox(State(state): State<Arc<AppState>>, auth: AuthUser, axum::extract::Query(query): axum::extract::Query<InboxQuery>) -> Result<Json<serde_json::Value>> {
    Ok(Json(crate::bot_inbox::inbox(&state, &auth, query.after.as_deref(), query.wait.unwrap_or(0)).await?))
}

#[derive(Debug, Deserialize)]
struct CommandsBody {
    commands: Vec<crate::bot_inbox::BotCommand>,
}

async fn handle_put_commands(State(state): State<Arc<AppState>>, auth: AuthUser, Json(body): Json<CommandsBody>) -> Result<Json<serde_json::Value>> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/commands".into()));
    }
    if state.bot_addresses.is_address(auth.user_id as u64) {
        return Err(AppError::Forbidden("An address that posts has no commands".into()));
    }
    let commands = crate::bot_inbox::checked_commands(&body.commands)?;
    state.bot_commands.set(auth.user_id as u64, commands.clone())?;
    Ok(Json(json!({ "commands": commands })))
}

async fn handle_get_commands(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<serde_json::Value>> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/commands".into()));
    }
    Ok(Json(json!({ "commands": state.bot_commands.of(auth.user_id as u64) })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelCommandsQuery {
    channel_id: String,
}

async fn handle_channel_commands(State(state): State<Arc<AppState>>, auth: AuthUser, axum::extract::Query(query): axum::extract::Query<ChannelCommandsQuery>) -> Result<Json<serde_json::Value>> {
    Ok(Json(crate::bot_inbox::room_commands(&state, &auth, &query.channel_id).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PictureBody {
    bot_user_id: u64,
    picture: Option<String>,
}

async fn handle_picture(State(state): State<Arc<AppState>>, auth: AuthUser, Json(body): Json<PictureBody>) -> Result<Json<serde_json::Value>> {
    require_owner(&state, &auth).await?;
    if !state.bot_registry.is_bot(body.bot_user_id).await {
        return Err(AppError::NotFound("Bot not found".into()));
    }
    match state.member_ais.of(body.bot_user_id) {
        Ok(None) => {}
        Ok(Some(_)) => return Err(AppError::Conflict("This AI belongs to a member: only the server's own bots get a picture here".into())),
        Err(_) => return Err(AppError::ServiceUnavailable(crate::member_ai::STAFF_UNREADABLE.into())),
    }
    let picture = match body.picture.as_deref() {
        None | Some("") => String::new(),
        Some(url) => super::user::profile_image_url(&json!(url), "picture").map_err(AppError::BadRequest)?,
    };
    state.wdb.update_user(body.bot_user_id, wabidb::domain::UserUpdate { profile_picture: Some(picture.clone()), ..Default::default() }).await?;
    state.bot_policy.record(AuditEvent::new(body.bot_user_id, "picture_changed").actor(auth.user_id)).await;
    crate::socketio::announce_account(&state, body.bot_user_id as i64).await;
    Ok(Json(json!({ "botUserId": body.bot_user_id, "picture": picture })))
}
