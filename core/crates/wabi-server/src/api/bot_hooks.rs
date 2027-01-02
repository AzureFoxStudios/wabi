//! Addresses that post, and the public doors they open.
//!
//! Owner (password for making and renewing):
//! - POST /api/bot/addresses
//! - POST /api/bot/addresses/renew
//! - POST /api/bot/addresses/try
//!
//! Anyone who has the address:
//! - POST /api/hooks/{id}/{secret}
//! - POST /api/hooks/{id}/{secret}/github
//!
//! A wrong or dead address is always the same 404. The answer never names a
//! channel, a person or an id.

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::{domain::UserUpdate, engine::wabi_store::WabiStore};

use super::bots::{first_key, refuse_human_space, require_owner, stepup_header, take_back, BotSendMessageRequest};
use crate::{
    auth_extractor::AuthUser,
    bot_addresses::{self, AddressRecord},
    bot_policy::AuditEvent,
    error::{AppError, Result},
    state::AppState,
};

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/addresses", axum::routing::post(create))
        .route("/addresses/renew", axum::routing::post(renew))
        .route("/addresses/try", axum::routing::post(try_it))
}

pub fn public_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/hooks/{id}/{secret}", axum::routing::post(post_plain).layer(DefaultBodyLimit::max(bot_addresses::body_limit(false))))
        .route("/hooks/{id}/{secret}/github", axum::routing::post(post_github).layer(DefaultBodyLimit::max(bot_addresses::body_limit(true))))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateAddress {
    username: String,
    channel_id: String,
    #[serde(default)]
    picture: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BotOnly {
    bot_user_id: u64,
}

async fn create(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(req): Json<CreateAddress>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let stepup = stepup_header(&headers)?;
    let username = super::user::account_username(req.username.trim().trim_start_matches('@')).map_err(AppError::BadRequest)?;
    if wabidb::projections::users::is_service_bot_name(&username) || state.wdb.get_user_by_username(&username).await?.is_some() {
        return Err(AppError::BadRequest("Username already taken".into()));
    }
    let picture = match req.picture.as_deref().filter(|url| !url.is_empty()) {
        Some(url) => Some(super::user::profile_image_url(&json!(url), "picture").map_err(AppError::BadRequest)?),
        None => None,
    };
    let dummy = bcrypt::hash(uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
    let grants = super::invites::GRANTS.lock().await;
    let actor = auth.user_id;
    let channel_id = req.channel_id.clone();
    let made = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        let membership = state.membership_gate.clone().write_owned().await;
        let _membership = membership;
        let channel = super::bots::community_room(&state, &channel_id).await?;
        refuse_human_space(&state, &channel).await?;
        state.sync_name_rule().await;
        let user_id = state.wdb.create_user(&username, Some(&username.to_lowercase()), &dummy).await?;
        state.member_ais.forget_reused(user_id);
        if first_key(&state, user_id).await.is_err() {
            take_back(&state, user_id).await;
            return Err(AppError::ServiceUnavailable("The address was not made, because its account could not be saved".into()));
        }
        if let Some(picture) = picture {
            if state.wdb.update_user(user_id, UserUpdate { profile_picture: Some(picture), ..Default::default() }).await.is_err() {
                let _ = state.bot_registry.disable(user_id).await;
                take_back(&state, user_id).await;
                return Err(AppError::Internal("The picture could not be saved".into()));
            }
        }
        if let Err(error) = super::ai_list::give_rights(&state, actor, user_id, &channel, super::ai_list::Rights::Unasked).await {
            let _ = state.bot_registry.disable(user_id).await;
            let _ = state.bot_addresses.forget_bot(user_id);
            take_back(&state, user_id).await;
            return Err(error);
        }
        let (id, secret, hash) = crate::bot_addresses::BotAddresses::mint();
        let record = AddressRecord {
            id: id.clone(), bot_user_id: user_id, channel_id: channel.channel_id.clone(),
            secret_hash: hash, created_at_micros: crate::bot_policy::now_micros(),
        };
        if let Err(error) = state.bot_addresses.save(record) {
            let _ = state.bot_registry.disable(user_id).await;
            take_back(&state, user_id).await;
            return Err(error);
        }
        Ok(Json(json!({
            "botUserId": user_id,
            "username": username,
            "channelId": channel.channel_id,
            "address": format!("/api/hooks/{id}/{secret}"),
            "github": format!("/api/hooks/{id}/{secret}/github"),
        })))
    }).await;
    drop(grants);
    if let Ok(Json(made)) = &made {
        if let Some(bot) = made["botUserId"].as_u64() {
            state.bot_policy.record(AuditEvent::new(bot, "created").actor(actor)).await;
            if let Some(channel) = made["channelId"].as_str() {
                state.bot_policy.record(AuditEvent::new(bot, "channel_granted").channel(channel).actor(actor)).await;
            }
            crate::socketio::announce_account(&state, bot as i64).await;
        }
    }
    made
}

async fn renew(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(req): Json<BotOnly>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let stepup = stepup_header(&headers)?;
    let actor = auth.user_id;
    let bot = req.bot_user_id;
    let made = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        let Some(old) = state.bot_addresses.of_bot(bot) else {
            return Err(AppError::NotFound("Address not found".into()));
        };
        let (id, secret, hash) = crate::bot_addresses::BotAddresses::mint();
        state.bot_addresses.save(AddressRecord { id: id.clone(), secret_hash: hash, created_at_micros: crate::bot_policy::now_micros(), ..old })?;
        Ok(Json(json!({
            "botUserId": bot,
            "address": format!("/api/hooks/{id}/{secret}"),
            "github": format!("/api/hooks/{id}/{secret}/github"),
        })))
    }).await;
    if made.is_ok() {
        state.bot_policy.record(AuditEvent::new(bot, "token_rotated").actor(actor)).await;
    }
    made
}

async fn try_it(State(state): State<Arc<AppState>>, auth: AuthUser, Json(req): Json<BotOnly>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let Some(address) = state.bot_addresses.of_bot(req.bot_user_id) else {
        return Err(AppError::NotFound("Address not found".into()));
    };
    post_as_address(state, &address, "This address works.").await?;
    Ok(Json(json!({ "ok": true })))
}

async fn post_plain(State(state): State<Arc<AppState>>, Path((id, secret)): Path<(String, String)>, body: Bytes) -> Response {
    post_hook(state, id, secret, body, None).await
}

async fn post_github(State(state): State<Arc<AppState>>, Path((id, secret)): Path<(String, String)>, headers: HeaderMap, body: Bytes) -> Response {
    let event = headers.get("x-github-event").and_then(|value| value.to_str().ok()).unwrap_or("").to_owned();
    post_hook(state, id, secret, body, Some(event)).await
}

async fn post_hook(state: Arc<AppState>, id: String, secret: String, body: Bytes, github: Option<String>) -> Response {
    let gone = || (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found", "type": "NotFound" }))).into_response();
    let Some(address) = state.bot_addresses.admit(&id, &secret) else { return gone() };
    if body.len() > bot_addresses::body_limit(github.is_some()) {
        return (StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "error": "Too large", "type": "TooLarge" }))).into_response();
    }
    if let Err(wait) = state.bot_addresses.take_post(&id) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(axum::http::header::RETRY_AFTER, wait.to_string())],
            Json(json!({ "error": "Too many posts", "type": "TooManyRequests", "retryAfter": wait })),
        ).into_response();
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Send JSON", "type": "BadRequest" }))).into_response(),
    };
    let text = match github {
        Some(event) => bot_addresses::github_text(&event, &parsed),
        None => bot_addresses::plain_text(&parsed),
    };
    let text = match text {
        Ok(text) => bot_addresses::quiet_mentions(&text),
        Err(error) => return error.into_response(),
    };
    match post_as_address(state, &address, &text).await {
        Ok(()) => Json(bot_addresses::posted()).into_response(),
        Err(AppError::BadRequest(why) | AppError::Forbidden(why)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": why, "type": "BadRequest" }))).into_response(),
        Err(AppError::TooMuch { message, .. }) => (StatusCode::BAD_REQUEST, Json(json!({ "error": message, "type": "BadRequest" }))).into_response(),
        Err(_) => gone(),
    }
}

async fn post_as_address(state: Arc<AppState>, address: &AddressRecord, text: &str) -> Result<()> {
    if state.bots_paused().await {
        return Err(AppError::Forbidden(crate::auth_extractor::BOTS_PAUSED_MESSAGE.into()));
    }
    if !state.bot_registry.is_enabled(address.bot_user_id).await {
        return Err(AppError::NotFound("Not found".into()));
    }
    let Some(user) = state.wdb.get_user(address.bot_user_id).await? else {
        return Err(AppError::NotFound("Not found".into()));
    };
    let fingerprint = state.bot_registry.fingerprint(address.bot_user_id).await.ok_or_else(|| AppError::NotFound("Not found".into()))?;
    let auth = AuthUser {
        user_id: address.bot_user_id as i64,
        username: user.username,
        is_guest: false,
        jti: fingerprint,
        exp: i64::MAX,
        iat: 0,
        is_bot: true,
    };
    state.member_ai_use.note(address.bot_user_id);
    super::bots::post_as_bot(state, auth, BotSendMessageRequest::unasked(address.channel_id.clone(), text.to_owned()), None).await?;
    Ok(())
}
