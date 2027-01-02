//! Addresses that post, and the public door they open.
//!
//! Only the owner:
//! - POST /api/bot/addresses        {username, channelId, picture?}, with the password step-up
//! - POST /api/bot/addresses/renew  {botUserId}, with the password step-up; the old one is dead
//! - POST /api/bot/addresses/try    {botUserId}: posts a line, as somebody with the address would
//!
//! Anyone who has the address:
//! - POST /api/hooks/{id}/{secret}         `{"text"}`, or what a Discord webhook takes
//! - POST /api/hooks/{id}/{secret}/github  what GitHub sends
//!
//! A wrong or dead address is always the same 404, before anything of the body is read. No
//! answer names a channel, a person, an id or a word filter: whoever has the address may be
//! anybody. The owner reads why a post was refused in the log of the address.

use axum::{
    body::to_bytes,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::{domain::{ChannelKind, UserUpdate}, engine::wabi_store::WabiStore};

use super::{
    ai_list::{give_rights, make_account, Rights},
    bots::{community_room, post_as_bot, refuse_human_space, refuse_where_no_bot_works, require_owner, stepup_header, BotSendMessageRequest},
};
use crate::{
    auth_extractor::AuthUser,
    bot_addresses::{self, AddressRecord, BotAddresses},
    bot_policy::{now_micros, AuditEvent},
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
    // What is not a form with files is held to less than this in `read_body`.
    Router::new()
        .route("/hooks/{id}/{secret}", axum::routing::post(post_plain))
        .route("/hooks/{id}/{secret}/github", axum::routing::post(post_github))
        .layer(DefaultBodyLimit::max(bot_addresses::FORM_LIMIT))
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

fn shown_once(bot: u64, id: &str, secret: &str) -> Value {
    json!({
        "botUserId": bot,
        "address": format!("/api/hooks/{id}/{secret}"),
        "github": format!("/api/hooks/{id}/{secret}/github"),
    })
}

async fn create(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(req): Json<CreateAddress>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let stepup = stepup_header(&headers)?;
    let username = super::user::account_username(req.username.trim().trim_start_matches('@')).map_err(AppError::BadRequest)?;
    let picture = super::user::profile_image_url(&json!(req.picture), "picture").map_err(AppError::BadRequest)?;
    let actor = auth.user_id;
    // The order everywhere: names, then membership, then the owner's credentials.
    let grants = super::invites::GRANTS.lock().await;
    let membership = state.membership_gate.clone().write_owned().await;
    let made = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        let _membership = membership;
        let channel = community_room(&state, &req.channel_id).await?;
        refuse_human_space(&state, &channel).await?;
        if !super::channels::has_chat(&super::channels::channel_kind_to_type(channel.channel_kind, channel.asset_storage)) {
            return Err(AppError::BadRequest("An address can only post in a channel with a chat".into()));
        }
        refuse_where_no_bot_works(&state, None, &channel).await?;
        // In an announcement channel it posts because it was picked for it.
        let rights = if channel.channel_kind == ChannelKind::Announcement { Rights::Answer } else { Rights::Unasked };
        let account = make_account(&state, &username).await?;
        let (id, secret, secret_hash) = BotAddresses::mint();
        let finish = async {
            if !picture.is_empty() {
                state.wdb.update_user(account.bot, UserUpdate { profile_picture: Some(picture), ..Default::default() }).await?;
            }
            give_rights(&state, actor, account.bot, &channel, rights).await?;
            state.bot_addresses.save(AddressRecord {
                id: id.clone(),
                bot_user_id: account.bot,
                bot_key: account.fingerprint.clone(),
                channel_id: channel.channel_id.clone(),
                secret_hash,
                created_at_micros: now_micros(),
            })
        };
        if let Err(error) = finish.await {
            account.take_back(&state).await;
            return Err(error);
        }
        Ok((account.bot, channel.channel_id, username, id, secret))
    }).await;
    drop(grants);
    let (bot, channel, username, id, secret) = made?;
    state.bot_policy.record(AuditEvent::new(bot, "created").actor(actor)).await;
    state.bot_policy.record(AuditEvent::new(bot, "channel_granted").channel(&channel).actor(actor)).await;
    crate::socketio::announce_account(&state, bot as i64).await;
    let mut answer = shown_once(bot, &id, &secret);
    answer["username"] = json!(username);
    answer["channelId"] = json!(channel);
    Ok(Json(answer))
}

fn no_address() -> AppError {
    AppError::NotFound("Address not found".into())
}

async fn renew(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(req): Json<BotOnly>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let stepup = stepup_header(&headers)?;
    let (actor, bot) = (auth.user_id, req.bot_user_id);
    let made = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        let old = state.bot_addresses.of_bot(bot)?.ok_or_else(no_address)?;
        if state.bot_registry.fingerprint(bot).await.as_ref() != Some(&old.bot_key) {
            return Err(no_address()); // Dead for good: its bot is off or has another key.
        }
        let (id, secret, secret_hash) = BotAddresses::mint();
        state.bot_addresses.save(AddressRecord { id: id.clone(), secret_hash, created_at_micros: now_micros(), ..old })?;
        Ok(shown_once(bot, &id, &secret))
    }).await?;
    state.bot_policy.record(AuditEvent::new(bot, "address_renewed").actor(actor)).await;
    Ok(Json(made))
}

async fn try_it(State(state): State<Arc<AppState>>, auth: AuthUser, Json(req): Json<BotOnly>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let address = state.bot_addresses.of_bot(req.bot_user_id)?.ok_or_else(no_address)?;
    let bot = bot_of(&state, &address).await?.ok_or_else(no_address)?;
    if state.bots_paused().await {
        return Err(AppError::Forbidden(crate::auth_extractor::BOTS_PAUSED_MESSAGE.into()));
    }
    // It may have become one of those since.
    refuse_where_no_bot_works(&state, Some(req.bot_user_id), &community_room(&state, &address.channel_id).await?).await?;
    post(state, bot, &address, "This address works.").await?;
    Ok(Json(bot_addresses::posted()))
}

/// The bot an address posts as, while the address is good.
async fn bot_of(state: &AppState, address: &AddressRecord) -> Result<Option<AuthUser>> {
    let bot = address.bot_user_id;
    if state.bot_registry.fingerprint(bot).await.as_ref() != Some(&address.bot_key) {
        return Ok(None);
    }
    Ok(state.wdb.get_user(bot).await?.map(|user| AuthUser {
        user_id: bot as i64,
        username: user.username,
        is_guest: false,
        jti: address.bot_key.clone(),
        exp: i64::MAX,
        iat: 0,
        is_bot: true,
    }))
}

/// As any post of a bot: the same checks, the same limits of the channel, the same log.
async fn post(state: Arc<AppState>, bot: AuthUser, address: &AddressRecord, text: &str) -> Result<()> {
    state.member_ai_use.note(address.bot_user_id, &address.bot_key);
    post_as_bot(state, bot, BotSendMessageRequest::unasked(address.channel_id.clone(), text.to_owned()), None).await.map(drop)
}

#[derive(Deserialize, Default)]
struct Wait {
    wait: Option<String>,
}

async fn post_plain(State(state): State<Arc<AppState>>, Path((id, secret)): Path<(String, String)>, Query(query): Query<Wait>, request: Request) -> Response {
    let Some((bot, address)) = admitted(&state, &id, &secret).await else { return gone() };
    let body = match read_body(&state, &address, request, bot_addresses::PLAIN_LIMIT).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let answer = say(state, bot, &address, &bot_addresses::plain_text(&body)).await;
    // Programs made for Discord look for exactly this.
    if answer.status().is_success() && bot_addresses::is_discords(&body) && query.wait.as_deref() != Some("true") {
        return StatusCode::NO_CONTENT.into_response();
    }
    answer
}

async fn post_github(State(state): State<Arc<AppState>>, Path((id, secret)): Path<(String, String)>, headers: HeaderMap, request: Request) -> Response {
    let Some((bot, address)) = admitted(&state, &id, &secret).await else { return gone() };
    let body = match read_body(&state, &address, request, bot_addresses::GITHUB_LIMIT).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let event = headers.get("x-github-event").and_then(|value| value.to_str().ok()).unwrap_or_default();
    match bot_addresses::github_text(event, &body) {
        Some(text) => say(state, bot, &address, &text).await,
        // GitHub shows a red mark for every other answer.
        None => Json(json!({ "ok": true, "posted": false })).into_response(),
    }
}

async fn admitted(state: &AppState, id: &str, secret: &str) -> Option<(AuthUser, AddressRecord)> {
    let address = state.bot_addresses.admit(id, secret)?;
    let bot = bot_of(state, &address).await.ok().flatten()?;
    Some((bot, address))
}

fn refused(status: StatusCode, kind: &str, why: &str) -> Response {
    (status, Json(json!({ "error": why, "type": kind }))).into_response()
}

fn gone() -> Response {
    refused(StatusCode::NOT_FOUND, "NotFound", "Not found")
}

fn too_large() -> Response {
    refused(StatusCode::PAYLOAD_TOO_LARGE, "TooLarge", "This is too large. An address takes 64 kB of text, and 1 MB from GitHub")
}

fn not_json() -> Response {
    refused(StatusCode::BAD_REQUEST, "BadRequest", "This is no JSON")
}

fn wait(seconds: u64) -> Response {
    // Discord's programs read `retry_after`.
    let body = json!({ "error": format!("Too many posts. Try again in {seconds} seconds"), "type": "TooManyRequests", "retry_after": seconds });
    (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, seconds.to_string())], Json(body)).into_response()
}

/// What was sent, as JSON, whichever way it was wrapped: JSON itself, GitHub's usual form with
/// `payload`, a form with the fields themselves (`curl -d content=hi`), or the form with files
/// that Discord's programs send. Counts against the address before it reads.
async fn read_body(state: &AppState, address: &AddressRecord, request: Request, most: usize) -> std::result::Result<Value, Response> {
    state.bot_addresses.take_post(address.bot_user_id).map_err(wait)?;
    let kind = request.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default().trim_start().to_ascii_lowercase();
    if kind.starts_with("multipart/form-data") {
        return read_form_with_files(request, most).await;
    }
    let body = to_bytes(request.into_body(), most).await.map_err(|_| too_large())?;
    // curl calls its data a form unless it is told otherwise.
    if kind.starts_with("application/x-www-form-urlencoded") && body.trim_ascii_start().first() != Some(&b'{') {
        if let Some(payload) = ["payload", "payload_json"].iter().find_map(|key| bot_addresses::form_value(&body, key)) {
            return serde_json::from_str(&payload).map_err(|_| not_json());
        }
        return Ok(fields(["text", "content"].map(|key| (key, bot_addresses::form_value(&body, key)))));
    }
    serde_json::from_slice(&body).map_err(|_| not_json())
}

fn fields(given: [(&str, Option<String>); 2]) -> Value {
    Value::Object(given.into_iter().filter_map(|(key, value)| Some((key.to_owned(), json!(value?)))).collect())
}

/// Files are read past piece by piece and kept nowhere.
async fn read_form_with_files(request: Request, most: usize) -> std::result::Result<Value, Response> {
    let mut form = Multipart::from_request(request, &()).await.map_err(|_| not_json())?;
    let (mut payload, mut text, mut content) = (None, None, None);
    while let Some(mut field) = form.next_field().await.map_err(|error| refused(error.status(), "BadRequest", "This form cannot be read"))? {
        let place = match (field.file_name(), field.name()) {
            (None, Some("payload_json")) => Some(&mut payload),
            (None, Some("text")) => Some(&mut text),
            (None, Some("content")) => Some(&mut content),
            _ => None,
        };
        let mut bytes = Vec::new();
        while let Some(piece) = field.chunk().await.map_err(|error| refused(error.status(), "BadRequest", "This form cannot be read"))? {
            if place.is_some() {
                if bytes.len() + piece.len() > most {
                    return Err(too_large());
                }
                bytes.extend_from_slice(&piece);
            }
        }
        if let Some(place) = place {
            *place = Some(String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    match payload {
        Some(payload) => serde_json::from_str(&payload).map_err(|_| not_json()),
        None => Ok(fields([("text", text), ("content", content)])),
    }
}

async fn say(state: Arc<AppState>, bot: AuthUser, address: &AddressRecord, text: &str) -> Response {
    let text = bot_addresses::quiet_mentions(text);
    if !bot_addresses::spoken(&text) {
        return refused(StatusCode::BAD_REQUEST, "BadRequest", "There is no text in this. Send {\"text\": \"hello\"}, or content or embeds as for a Discord webhook");
    }
    if let Some((_, why)) = crate::message_content::text_refusal(&text) {
        return refused(StatusCode::BAD_REQUEST, "BadRequest", why);
    }
    if state.bots_paused().await {
        return refused(StatusCode::SERVICE_UNAVAILABLE, "Unavailable", "Bots are paused on this server. Try again later");
    }
    match post(state, bot, address, &text).await {
        Ok(()) => Json(bot_addresses::posted()).into_response(),
        Err(AppError::TooManyRequests(_)) => wait(60),
        Err(AppError::BadRequest(_) | AppError::Forbidden(_) | AppError::Restricted { .. } | AppError::Conflict(_) | AppError::TooMuch { .. } | AppError::NotFound(_)) => {
            refused(StatusCode::FORBIDDEN, "Forbidden", "This post was not taken. The owner of the server can read why, in the log of this address")
        }
        Err(error) => {
            tracing::warn!(%error, bot = address.bot_user_id, "a post of an address could not be stored");
            refused(StatusCode::SERVICE_UNAVAILABLE, "Unavailable", "The server could not take this right now. Try again in a moment")
        }
    }
}
