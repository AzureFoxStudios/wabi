//! Members' own AIs over HTTP. What an AI of a member may do is decided in
//! `crate::member_ai`.
//!
//! - POST /api/bot/member-ai/request {username, note?}   a registered member asks
//! - GET  /api/bot/member-ai/mine                        their own requests
//! - GET  /api/bot/member-ai/requests                    the owner: every request
//! - POST /api/bot/member-ai/approve {requestId}         the owner, with step-up
//! - POST /api/bot/member-ai/withdraw {requestId}        the member takes it back
//! - POST /api/bot/member-ai/deny {requestId, reason?}   the owner; the member reads
//!   the reason
//! - POST /api/bot/member-ai/pause {botUserId, paused}   its keeper or the owner;
//!   to resume needs step-up
//! - POST /api/bot/member-ai/retire {botUserId}          the owner, for good
//! - POST /api/bot/member-ai/connect, /disconnect, GET /connections: the keeper
//!   signs it in; see `super::member_ai_connect`
//! - POST /api/bot/member-ai/computer {origin}          the account and address of
//!   the member's own computer; see `super::member_ai_computer`
//! - POST /api/bot/member-ai/channel-access              the keeper chooses its
//!   rooms, GET /rooms?botUserId= lists them; see `super::member_ai_rooms`
//! - GET  /api/bot/member-ai/audit?botUserId=            its log for its keeper;
//!   see `super::member_ai_log`
//! - POST /api/bot/member-ai/wake                        who may call it; see
//!   `super::member_ai_wake`
//! - POST /api/server-center/ai-accounts/{botUserId}/remove-from-room {channelId, reason}
//!   staff above the keeper
//!
//! Nobody is given a key: an approved AI has none that anybody knows.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

use super::bots::{require_owner, stepup_header, take_out};
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    bot_sponsor::is_member_in_good_standing,
    error::{AppError, Result},
    member_ai::{Refused, Request, StaffRefusal, Status, Unknown, MAX_NOTE, UNREADABLE},
    sidecar_store::SidecarError,
    state::{AppState, PeerAction},
};

pub(super) fn routes() -> Router<Arc<AppState>> {
    use axum::routing::{get, post};
    Router::new()
        .route("/request", post(request))
        .route("/mine", get(mine))
        .route("/requests", get(requests))
        .route("/approve", post(approve))
        .route("/deny", post(deny))
        .route("/withdraw", post(withdraw))
        .route("/pause", post(pause))
        .route("/retire", post(retire))
        .route("/connect", post(super::member_ai_connect::connect))
        .route("/computer", post(super::member_ai_computer::computer))
        .route("/connections", get(super::member_ai_connect::connections))
        .route("/disconnect", post(super::member_ai_connect::disconnect))
        .route("/channel-access", post(super::member_ai_rooms::channel_access))
        .route("/rooms", get(super::member_ai_rooms::rooms))
        .route("/audit", get(super::member_ai_log::audit))
        .route("/wake", post(super::member_ai_wake::wake))
}

pub(super) fn unreadable() -> AppError {
    AppError::ServiceUnavailable(UNREADABLE.into())
}

pub(super) fn not_changed(error: SidecarError) -> AppError {
    tracing::error!(%error, "members' AIs");
    match error {
        SidecarError::Unreadable(_) => unreadable(),
        SidecarError::NotSaved(_) => AppError::Internal("the change could not be saved to bot_requests.json".into()),
    }
}

/// The same answer for somebody else's AI and for none.
pub(super) fn not_yours() -> AppError {
    AppError::NotFound("No such AI of yours".into())
}

fn all(state: &AppState) -> Result<Vec<Request>> {
    state.member_ais.refresh();
    state.member_ais.all().map_err(|Unknown| unreadable())
}

/// Only a registered person has requests. Guests and bots are told so.
pub(super) async fn require_member(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_bot || auth.is_guest || auth.user_id <= 0 || !is_member_in_good_standing(state, auth.user_id as u64).await? {
        return Err(AppError::Forbidden("Only registered members can have an AI of their own".into()));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ask {
    username: String,
    #[serde(default)]
    note: String,
}

async fn request(State(state): State<Arc<AppState>>, auth: AuthUser, Json(ask): Json<Ask>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    // Held to the end: a sign-out or a ban saved before this line is seen.
    let _credential = auth.admit_current(&state).await?;
    all(&state)?;
    let name = super::user::account_username(&ask.username).map_err(AppError::BadRequest)?;
    let note = super::user::profile_text(&json!(ask.note), "Note", MAX_NOTE, true).map_err(AppError::BadRequest)?;
    super::auth::refuse_taken_names(&state, &[(&name, "Username")]).await?;
    match state.member_ais.ask(auth.user_id as u64, &name, &note).map_err(not_changed)? {
        Ok(id) => Ok(Json(json!({ "requestId": id, "status": Status::Open }))),
        Err(_) => Err(AppError::Conflict("You already have a request waiting".into())),
    }
}

async fn mine(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let switched_off = state.bot_registry.switched_off().await;
    let mut own: Vec<Value> = all(&state)?.iter()
        .filter(|request| request.member_user_id == auth.user_id as u64)
        .map(|request| {
            let mut row = view(request);
            row["lastUsedAt"] = json!(request.bot_user_id.and_then(|bot| state.member_ai_use.last(bot)));
            row["switchedOff"] = json!(request.bot_user_id.is_some_and(|bot| switched_off.contains(&bot)));
            row
        })
        .collect();
    for row in &mut own {
        name_as_it_is(&state, row).await?;
    }
    Ok(Json(json!({
        "requests": own,
        // What the owner set for every AI and a member cannot read elsewhere.
        "allAisPaused": state.bots_paused().await,
        "aisMayTalk": state.ai_talk_policy().await.on,
    })))
}

fn view(request: &Request) -> Value {
    json!({
        "requestId": request.request_id,
        "username": request.username,
        "note": request.note,
        "reason": request.answer,
        "status": request.status,
        "createdAt": request.created_at,
        "decidedAt": request.decided_at,
        "botUserId": request.bot_user_id,
        "pausedByKeeper": request.paused_by_keeper,
        "pausedByOwner": request.paused_by_owner,
        "retiredAt": request.retired_at,
        "wake": request.wake,
        "computer": request.is_computer(),
    })
}

/// The owner can rename an AI: the request keeps the name that was asked for, and a
/// list shows the one it has.
async fn name_as_it_is(state: &AppState, row: &mut Value) -> Result<()> {
    if let Some(bot) = row["botUserId"].as_u64() {
        if let Some(user) = state.wdb.get_user(bot).await? {
            row["username"] = json!(user.username);
        }
    }
    Ok(())
}

async fn requests(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let all = all(&state)?;
    let switched_off = state.bot_registry.switched_off().await;
    let mut rows = Vec::with_capacity(all.len());
    for request in &all {
        let member = request.member_user_id;
        let mut row = view(request);
        name_as_it_is(&state, &mut row).await?;
        row["memberUserId"] = json!(member);
        row["memberName"] = json!(state.wdb.get_user(member).await?.map(|user| user.username));
        // Its key was switched off with `/bot/disable`. No new one is given for it.
        row["switchedOff"] = json!(request.bot_user_id.is_some_and(|bot| switched_off.contains(&bot)));
        // Whether the member could keep an AI today.
        row["memberInGoodStanding"] = json!(is_member_in_good_standing(&state, member).await?);
        row["keptByMember"] = json!(all.iter().filter(|other| other.member_user_id == member && other.status == Status::Approved && !other.is_computer()).count());
        // A letter of another alphabet can look like a plain one.
        row["nonAsciiCodepoints"] = json!(row["username"].as_str().unwrap_or_default().chars().filter(|c| !c.is_ascii()).map(|c| format!("U+{:04X}", c as u32)).collect::<Vec<_>>());
        rows.push(row);
    }
    Ok(Json(json!({ "requests": rows })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Which {
    request_id: String,
}

fn not_open(refused: Refused) -> AppError {
    match refused {
        Refused::NotFound => AppError::NotFound("No such request".into()),
        _ => AppError::Conflict("This request was already answered".into()),
    }
}

async fn approve(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(which): Json<Which>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let stepup = stepup_header(&headers)?;
    // As for every bot: no password can match it.
    let dummy = bcrypt::hash(uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
    let actor = auth.user_id;
    // The order of bot creation: names, then the owner's credentials.
    let grants = super::invites::GRANTS.lock().await;
    let made = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        // Two approvals at once: the second finds the request answered.
        let _deciding = state.member_ais.deciding.lock().await;
        let request = all(&state)?.into_iter().find(|request| request.request_id == which.request_id).ok_or_else(|| not_open(Refused::NotFound))?;
        if request.status != Status::Open {
            return Err(not_open(Refused::Decided));
        }
        if !is_member_in_good_standing(&state, request.member_user_id).await? {
            return Err(AppError::Conflict("This member can no longer keep an AI".into()));
        }
        let name = request.username;
        super::auth::refuse_taken_names(&state, &[(&name, "Username")]).await?;
        let bot = state.wdb.create_user(&name, Some(&name.to_lowercase()), &dummy).await?;
        state.member_ais.forget_reused(bot);
        // The key is dropped here, unseen.
        super::bots::first_key(&state, bot).await?;
        match state.member_ais.decide(&request.request_id, Some(bot), None, actor) {
            Ok(Ok(())) => Ok((request.request_id, bot, name)),
            failed => {
                // Nobody has its key. Off as well, so that it is plain what it is.
                if let Err(error) = state.bot_registry.disable(bot).await {
                    tracing::error!(%error, bot, "an AI account of a failed approval could not be switched off");
                }
                if let Err(error) = failed {
                    tracing::error!(%error, bot, "an approval could not be saved");
                }
                // Otherwise the name would be taken when the owner approves again.
                super::bots::take_back(&state, bot).await;
                Err(AppError::Internal("The approval was not saved, so no AI account was made. Try again".into()))
            }
        }
    }).await;
    drop(grants);
    let (request_id, bot, name) = made?;
    state.bot_policy.record(AuditEvent::new(bot, "member_ai_approved").actor(actor)).await;
    crate::socketio::announce_account(&state, bot as i64).await;
    Ok(Json(json!({ "requestId": request_id, "botUserId": bot, "username": name })))
}

/// Only while it is open. Somebody else's gets the answer of one that does not exist.
async fn withdraw(State(state): State<Arc<AppState>>, auth: AuthUser, Json(which): Json<Which>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let member = auth.user_id as u64;
    state.keeper_bot_operation(auth, None, move |state| async move {
        // An approval that is under way finishes first, and then this comes too late.
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.withdraw(member, &which.request_id).map_err(not_changed)?.map_err(not_open)?;
        Ok(Json(json!({ "requestId": which.request_id, "withdrawn": true })))
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Deny {
    request_id: String,
    #[serde(default)]
    reason: String,
}

async fn deny(State(state): State<Arc<AppState>>, auth: AuthUser, Json(which): Json<Deny>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let reason = super::user::profile_text(&json!(which.reason), "Reason", MAX_NOTE, true).map_err(AppError::BadRequest)?;
    let reason = Some(reason).filter(|reason| !reason.trim().is_empty());
    let actor = auth.user_id;
    state.owner_bot_operation(auth, move |state| async move {
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.decide(&which.request_id, None, reason, actor).map_err(not_changed)?.map_err(not_open)?;
        Ok(Json(json!({ "requestId": which.request_id, "status": Status::Denied })))
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pause {
    bot_user_id: u64,
    paused: bool,
}

/// The keeper and the owner each have a pause of their own, and the AI works only
/// without either.
async fn pause(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(change): Json<Pause>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let stepup = if change.paused {
        None
    } else {
        Some(stepup_header(&headers).map_err(|_| AppError::Unauthorized("Confirm your password again to resume this AI".into()))?)
    };
    let (actor, bot, paused) = (auth.user_id, change.bot_user_id, change.paused);
    // What was let in before the pause has finished when this answers.
    let membership = state.membership_gate.clone().write_owned().await;
    let (by_owner, saved) = state.keeper_bot_operation(auth, stepup, move |state| async move {
        let _membership = membership;
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        let ai = match state.member_ais.of(bot) {
            Ok(ai) => ai.ok_or_else(not_yours)?,
            // The owner's pause is kept in memory until the file can be saved.
            Err(Unknown) if paused && state.is_owner(actor).await && state.bot_registry.is_bot(bot).await => {
                state.member_ais.hold(bot);
                return Ok((true, false));
            }
            Err(Unknown) => return Err(unreadable()),
        };
        let by_owner = ai.keeper as i64 != actor;
        if by_owner && !state.is_owner(actor).await {
            return Err(not_yours());
        }
        state.member_ais.pause(bot, by_owner, paused).map_err(not_changed)?.map_err(|refused| match refused {
            Refused::Decided if by_owner => AppError::Conflict("This AI was already retired".into()),
            _ => not_yours(),
        })?;
        // The former owner's pause is the new owner's to end, also on their own AI.
        if !by_owner && !paused && state.is_owner(actor).await {
            state.member_ais.pause(bot, true, false).map_err(not_changed)?.map_err(|_| not_yours())?;
        }
        Ok((by_owner, true))
    }).await?;
    let event = if paused { "member_ai_paused" } else { "member_ai_resumed" };
    state.bot_policy.record(AuditEvent::new(bot, event).actor(actor)).await;
    if !saved {
        return Ok(Json(json!({
            "botUserId": bot, "paused": true, "by": "owner", "saved": false,
            "note": "No member's AI works while bot_requests.json cannot be read. This one stays paused after the repair, unless the server is restarted first: then pause it again",
        })));
    }
    let ai = state.member_ais.all().ok().into_iter().flatten().find(|request| request.bot_user_id == Some(bot));
    Ok(Json(json!({
        "botUserId": bot,
        "paused": paused,
        "by": if by_owner { "owner" } else { "keeper" },
        "pausedByKeeper": ai.as_ref().map(|ai| ai.paused_by_keeper),
        "pausedByOwner": ai.as_ref().map(|ai| ai.paused_by_owner),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Retire {
    bot_user_id: u64,
}

/// Off, signed out, out of its community rooms and, when its line can be read, marked as retired.
async fn end(state: &Arc<AppState>, bot: u64, known: bool) -> Result<Vec<String>> {
    // First its key, so that it has stopped whatever happens next.
    state.bot_registry.disable(bot).await?;
    super::member_ai_connect::forget(state, bot).await;
    let rooms = super::ai_list::leave_every_room(state, bot).await?;
    if known {
        state.member_ais.retire(bot).map_err(not_changed)?.map_err(|_| AppError::Conflict("This AI was already retired".into()))?;
    }
    Ok(rooms)
}

/// Only takes away, so it asks for no password. It works also while it cannot be
/// read whose AI this is: then the AI is switched off and leaves its rooms, and
/// the mark that says "retired" has to wait for the repair.
async fn retire(State(state): State<Arc<AppState>>, auth: AuthUser, Json(which): Json<Retire>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let (actor, bot) = (auth.user_id, which.bot_user_id);
    let membership = state.membership_gate.clone().write_owned().await;
    let (rooms, marked, computer) = state.owner_bot_operation(auth, move |state| async move {
        let _membership = membership;
        let _deciding = state.member_ais.deciding.lock().await;
        if !state.bot_registry.is_bot(bot).await {
            return Err(AppError::NotFound("No such AI".into()));
        }
        state.member_ais.refresh();
        let known = match state.member_ais.of(bot) {
            Ok(None) => return Err(AppError::NotFound("This is not a member's AI; switch it off instead".into())),
            Ok(Some(ai)) if ai.retired => return Err(AppError::Conflict("This AI was already retired".into())),
            Ok(Some(_)) => true,
            Err(Unknown) => false,
        };
        // The member's computer was let in on the word for their AIs. It ends with the last
        // of them, and first: if it cannot, the owner can try again.
        let computer = if known { state.member_ais.computer_ending_with(bot, &state.bot_registry.switched_off_now()) } else { None };
        let mut rooms = Vec::new();
        if let Some(computer) = computer {
            rooms.extend(end(&state, computer, true).await?.into_iter().map(|room| (computer, room)));
        }
        rooms.extend(end(&state, bot, known).await?.into_iter().map(|room| (bot, room)));
        Ok((rooms, known, computer))
    }).await?;
    let event = if marked { "member_ai_retired" } else { "disabled" };
    state.bot_policy.record(AuditEvent::new(bot, event).actor(actor)).await;
    if let Some(computer) = computer {
        state.bot_policy.record(AuditEvent::new(computer, "member_ai_retired").actor(actor)).await;
    }
    for gone in computer.into_iter().chain([bot]) {
        super::ai_list::tell_gone(&state, gone).await;
    }
    for (bot, room) in &rooms {
        state.bot_policy.record(AuditEvent::new(*bot, "channel_revoked").channel(room).actor(actor)).await;
    }
    let mut answer = json!({ "botUserId": bot, "retired": marked, "switchedOff": true, "roomsLeft": rooms.iter().filter(|(of, _)| *of == bot).count(), "computerRetired": computer.is_some() });
    if !marked {
        answer["note"] = json!("The AI is switched off and out of its rooms. bot_requests.json cannot be read, so it is not marked as retired yet: retire it again after the repair");
    }
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TakeOut {
    channel_id: String,
    reason: String,
}

/// Staff take a member's AI out of a community room they can open themselves.
/// Only a channel ban keeps it out: it can be let in again.
pub(super) async fn remove_from_room(State(state): State<Arc<AppState>>, _signed_in: AuthUser, headers: HeaderMap, Path(bot): Path<u64>, Json(input): Json<TakeOut>) -> Response {
    let (actor, _) = match super::server_center::staff_auth(&headers, &state).await {
        Ok(staff) => staff,
        Err(response) => return response,
    };
    match take_out_as_staff(state, actor, bot, input, Some(PeerAction::RemoveAiFromRoom)).await {
        Ok(removed) => Json(json!({ "removed": removed })).into_response(),
        Err(refused) => refused.into_response(),
    }
}

async fn take_out_as_staff(state: Arc<AppState>, actor: i64, bot: u64, input: TakeOut, peer: Option<PeerAction>) -> Result<bool> {
    let reason = super::user::profile_text(&json!(input.reason), "Reason", 280, false).map_err(AppError::BadRequest)?;
    if i64::try_from(bot).is_err() || !state.bot_registry.is_bot(bot).await {
        return Err(AppError::NotFound("Not an AI account".into()));
    }
    // An id shaped like a private chat gets one answer, whether there is one or not.
    let room = input.channel_id;
    if crate::channel_access::is_private_chat_id(&state, &room).await? {
        return Err(AppError::BadRequest("Staff have no power inside private chats".into()));
    }
    let membership = state.membership_gate.clone().write_owned().await;
    let (worker, room_id) = (state.clone(), room.clone());
    // A task of its own: a caller who hangs up leaves no half of it.
    let removed = state.instance_operations.spawn(async move {
        let _membership = membership;
        // Asked under the gate, so the rank is that of this moment.
        if let Some(refusal) = crate::member_ai::staff_refusal_or_peer(&worker, actor, bot as i64, peer).await {
            return Err(match refusal {
                StaffRefusal::Unknown => AppError::ServiceUnavailable(refusal.text().into()),
                _ => AppError::Forbidden(refusal.text().into()),
            });
        }
        // Banned while waiting for the gate.
        if !is_member_in_good_standing(&worker, actor as u64).await? {
            return Err(AppError::Forbidden("Staff access required".into()));
        }
        crate::channel_access::require_access(&worker, actor, &room_id).await?;
        let was_in = crate::channel_access::is_member(&worker, bot as i64, &room_id).await?;
        match take_out(&worker, bot, &room_id).await {
            // Out of the room, and only its "may write without being asked" mark could
            // not be saved: what was asked for has happened, so it is said and logged.
            Err(error) if was_in && !crate::channel_access::is_member(&worker, bot as i64, &room_id).await? => {
                tracing::error!(%error, bot, room = %room_id, "an AI was taken out of a room, but its post policy could not be saved");
                Ok(true)
            }
            answer => answer,
        }
    }).await.map_err(|_| AppError::Internal("taking an AI out of a room failed".into()))??;
    if removed {
        state.bot_policy.record(AuditEvent::new(bot, "channel_revoked").channel(&room).actor(actor).reason(&reason)).await;
    }
    Ok(removed)
}
