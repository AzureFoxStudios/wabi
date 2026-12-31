#![allow(dead_code)]
//! User routes
//!
//! Implements:
//! - GET /api/user/me
//! - PUT /api/user/settings
//! - GET /api/user/profile/{id}
//! - GET/PUT /api/user/layout

use axum::{
    extract::{Path, State},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::error::{AppError, Result};
use crate::state::AppState;
use wabidb::engine::wabi_store::WabiStore;

/// Shared REST/realtime validation. Empty values explicitly clear optional text.
pub(crate) fn profile_text(
    value: &serde_json::Value,
    field: &str,
    max: usize,
    clearable: bool,
) -> std::result::Result<String, String> {
    let text = match value {
        serde_json::Value::Null if clearable => "",
        serde_json::Value::String(text) => text.trim(),
        _ => return Err(format!("{field} must be text")),
    };
    if (!clearable && text.is_empty())
        || text.chars().count() > max
        || text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(format!(
            "{field} must be {}text of at most {max} characters without control characters",
            if clearable { "" } else { "nonempty " }
        ));
    }
    Ok(text.to_owned())
}

/// Emoji whose encoding needs a character that draws nothing by itself: a
/// style mark after a picture, a joiner between two pictures, a keycap, or the
/// tags of the England, Scotland and Wales flags. Only complete sequences
/// match, so a stray mark is still found. Names that differ only in these
/// marks clash (`wabidb::projections::users`).
pub(crate) fn emoji_sequences() -> &'static regex::Regex {
    static SEQUENCES: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    SEQUENCES.get_or_init(|| {
        const PICTURE: &str =
            r"\p{Extended_Pictographic}(?:\x{FE0F}|[\x{1F3FB}-\x{1F3FF}])?";
        // A black flag, "gb", then "eng", "sct" or "wls", and the end tag.
        const NATIONS: &str = r"\x{1F3F4}\x{E0067}\x{E0062}(?:\x{E0065}\x{E006E}\x{E0067}|\x{E0073}\x{E0063}\x{E0074}|\x{E0077}\x{E006C}\x{E0073})\x{E007F}";
        regex::Regex::new(&format!(
            r"[0-9#*]\x{{FE0F}}\x{{20E3}}|{NATIONS}|{PICTURE}(?:\x{{200D}}{PICTURE})*"
        ))
        .expect("constant emoji pattern")
    })
}

/// A new or changed account name: 1-32 visible characters after trimming,
/// and not the reserved service-bot name.
/// Applies to new input only; stored names are not rewritten.
pub(crate) fn account_username(raw: &str) -> std::result::Result<String, String> {
    let name = raw.trim();
    let invisible = |c: char| {
        matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{17B4}'..='\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{2800}'
                | '\u{2D7F}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{FFF0}'..='\u{FFFB}'
                | '\u{10A3F}'
                | '\u{1107F}'
                | '\u{110BD}'
                | '\u{110CD}'
                | '\u{13430}'..='\u{1343F}'
                | '\u{16FE4}'
                | '\u{1BC9D}'..='\u{1BC9E}'
                | '\u{1BCA0}'..='\u{1BCA3}'
                | '\u{1D159}'
                | '\u{1D165}'..='\u{1D182}'
                | '\u{E0000}'..='\u{E0FFF}'
        )
    };
    let count = name.chars().count();
    if count == 0 || count > 32 {
        return Err("Username must be 1-32 visible characters".into());
    }
    let outside_emoji = emoji_sequences().replace_all(name, " ");
    if outside_emoji.chars().any(|c| c.is_control() || invisible(c)) {
        return Err("Username contains a hidden character; type it again without it".into());
    }
    // `@name` reads as somebody's permanent handle, on profiles and at sign-in.
    if name.starts_with(['@', '\u{FF20}', '\u{FE6B}']) {
        return Err("Username cannot start with @".into());
    }
    // Reserved: servers from before December 2026 have a bot account with this name.
    if wabidb::projections::users::is_service_bot_name(name) {
        return Err("Username already taken".into());
    }
    Ok(name.to_owned())
}

/// How guests are shown (owner's answer 7). The default is the strict side:
/// no picture of the guest's own and no generic one.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct GuestMediaPolicy {
    pub images_allowed: bool,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
}

impl GuestMediaPolicy {
    pub(crate) fn from_policies(policies: &serde_json::Map<String, serde_json::Value>) -> Self {
        let images_allowed = match policies.get("guest_profile_images") {
            None => true,
            Some(saved) => match saved.get("guestImagesAllowed").and_then(serde_json::Value::as_bool) {
                Some(allowed) => allowed,
                None => {
                    tracing::warn!("guest_profile_images: saved value is malformed; reads as off");
                    false
                }
            },
        };
        let generic = |field: &str| {
            policies
                .get("guest_default_media")
                .and_then(|media| media.get(field))
                .and_then(|value| profile_image_url(value, field).ok())
                .filter(|url| !url.is_empty())
        };
        Self { images_allowed, avatar_url: generic("avatarUrl"), banner_url: generic("bannerUrl") }
    }

    /// The picture a guest is shown with.
    pub(crate) fn picture(&self, own: Option<String>) -> Option<String> {
        own.filter(|url| self.images_allowed && !url.is_empty()).or_else(|| self.avatar_url.clone())
    }

    /// Put the pictures a guest may show into a finished user view. Views of
    /// registered accounts, bots included, are left alone.
    pub(crate) fn apply_to_view(&self, view: &mut serde_json::Value) {
        if view["isRegistered"] == true {
            return;
        }
        let own = |view: &serde_json::Value, key: &str| view[key].as_str().map(str::to_owned);
        view["profilePicture"] = self.picture(own(view, "profilePicture")).into();
        view["bannerUrl"] = own(view, "bannerUrl")
            .filter(|url| self.images_allowed && !url.is_empty())
            .or_else(|| self.banner_url.clone())
            .into();
        if !self.images_allowed {
            view["overlayUrl"] = serde_json::Value::Null;
        }
    }
}

pub(crate) const GUEST_IMAGES_REFUSED: &str =
    "Guests cannot set a profile picture, banner or overlay on this server";

/// True when `data` sets one of these image fields to something. Clearing one
/// (null or empty) does not count.
pub(crate) fn sets_profile_image(data: &serde_json::Value, keys: &[&str]) -> bool {
    keys.iter().any(|key| match data.get(*key) {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::String(url)) => !url.trim().is_empty(),
        Some(_) => true,
    })
}

pub(crate) fn profile_image_url(
    value: &serde_json::Value,
    field: &str,
) -> std::result::Result<String, String> {
    // Without the signed part: that is a key, and it runs out.
    let url = &match value {
        serde_json::Value::Null => String::new(),
        serde_json::Value::String(url) => crate::upload_uses::plain_upload_path(url.trim()),
        _ => return Err(format!("{field} must be an image URL or null")),
    };
    if url.is_empty() {
        return Ok(String::new());
    }
    if url.len() > 2048 || url.chars().any(char::is_control) {
        return Err(format!("invalid {field} image URL"));
    }
    let https = url.starts_with("https://")
        && reqwest::Url::parse(url).is_ok_and(|parsed| parsed.host_str().is_some());
    if !(url.starts_with("/uploads/") || url.starts_with("/api/") || https) {
        return Err(format!(
            "{field} must use an uploaded image path or HTTPS URL"
        ));
    }
    // The app puts it into a style. These could end the address there and add
    // rules of somebody else's making; encoded they mean the same.
    let mut safe = String::with_capacity(url.len());
    for c in url.chars() {
        match c {
            '"' | '\'' | '(' | ')' | '\\' | ' ' => safe.push_str(&format!("%{:02X}", c as u32)),
            c => safe.push(c),
        }
    }
    Ok(safe)
}

pub(crate) fn profile_font(value: &serde_json::Value) -> std::result::Result<String, String> {
    let value = match value {
        serde_json::Value::Null => serde_json::json!({}),
        serde_json::Value::String(family) if family.is_empty() => serde_json::json!({}),
        serde_json::Value::String(family) => serde_json::json!({ "family": family }),
        serde_json::Value::Object(_) => value.clone(),
        _ => return Err("usernameFont must be a style object or legacy font name".into()),
    };
    let object = value.as_object().expect("normalized font object");
    if let Some(key) = object.keys().find(|key| {
        !["design", "preset", "family", "size", "weight", "style"].contains(&key.as_str())
    }) {
        return Err(format!("unknown usernameFont field: {key}"));
    }
    let font: wabi_core::UsernameFont =
        serde_json::from_value(value).map_err(|error| format!("invalid usernameFont: {error}"))?;
    for (field, value, allowed) in [
        (
            "family",
            font.family.as_deref(),
            &[
                "inherit",
                "Arial",
                "Georgia",
                "Times New Roman",
                "Comic Sans MS",
                "Courier New",
                "Trebuchet MS",
                "Verdana",
                "Impact",
                "Palatino",
                "Helvetica",
            ][..],
        ),
        (
            "size",
            font.size.as_deref(),
            &["0.9em", "1em", "1.2em", "1.4em", "16px"][..],
        ),
        (
            "weight",
            font.weight.as_deref(),
            &["400", "500", "600", "700"][..],
        ),
        ("style", font.style.as_deref(), &["normal", "italic"][..]),
        (
            "preset",
            font.preset.as_deref(),
            &["none", "ember", "ocean", "mint", "violet"][..],
        ),
    ] {
        if value.is_some_and(|value| !allowed.contains(&value)) {
            return Err(format!("unsupported usernameFont.{field}"));
        }
    }
    if let Some(design) = &font.design {
        design.validate()?;
    }
    serde_json::to_string(&font).map_err(|error| error.to_string())
}

/// `current_name` is the stored account name. Sent back unchanged it is left
/// alone: a name from before today's rules must not block another field.
pub(crate) fn profile_user_patch(
    data: &serde_json::Value,
    current_name: Option<&str>,
) -> std::result::Result<wabidb::domain::UserUpdate, String> {
    let mut patch = wabidb::domain::UserUpdate::default();
    if let Some(value) = data.get("username") {
        let raw = value.as_str().ok_or("username must be text")?;
        if current_name != Some(raw) {
            patch.username = Some(account_username(raw)?);
        }
    }
    if let Some(value) = data.get("profilePicture") {
        patch.profile_picture = Some(profile_image_url(value, "profilePicture")?);
    }
    if let Some(value) = data.get("usernameFont") {
        patch.username_font = Some(profile_font(value)?);
    }
    if let Some(value) = data.get("bio") {
        patch.bio = Some(profile_text(value, "bio", 280, true)?);
    }
    if let Some(value) = data.get("statusMessage") {
        patch.status_message = Some(profile_text(value, "statusMessage", 120, true)?);
    }
    if let Some(value) = data.get("color") {
        let color = profile_text(value, "color", 64, true)?;
        patch.color = Some(format!("\0{color}"));
    }
    Ok(patch)
}

/// Merge one container slot without discarding unrelated preferences.
pub(crate) fn merge_user_container(
    root: serde_json::Value,
    key: &str,
    value: serde_json::Value,
) -> serde_json::Value {
    let mut object = match root {
        serde_json::Value::Object(object)
            if object.is_empty()
                || object.keys().any(|key| {
                    [
                        "layout",
                        "theme",
                        "railDensity",
                        "railSide",
                        "background_image",
                        "profile_media",
                    ]
                    .contains(&key.as_str())
                }) =>
        {
            object
        }
        serde_json::Value::Null => serde_json::Map::new(),
        legacy => {
            let mut object = serde_json::Map::new();
            object.insert("layout".into(), legacy);
            object
        }
    };
    object.insert(key.into(), value);
    serde_json::Value::Object(object)
}

/// Drop stored banner/overlay URLs that `profile_image_url` refuses. Values
/// written before that rule covered every writer (the old layout PUT) can
/// still sit in `profile_media`; readers and partial writers pass the stored
/// map through here so they neither broadcast nor carry those values forward.
pub(crate) fn sanitize_stored_profile_media(
    mut media: serde_json::Map<String, serde_json::Value>,
) -> serde_json::Map<String, serde_json::Value> {
    for key in ["banner_url", "overlay_url"] {
        if media
            .get(key)
            .is_some_and(|value| profile_image_url(value, key).is_err())
        {
            media.remove(key);
        }
    }
    media
}

pub(crate) fn profile_media_patch(
    data: &serde_json::Value,
    mut existing: serde_json::Map<String, serde_json::Value>,
) -> std::result::Result<serde_json::Map<String, serde_json::Value>, String> {
    for key in ["banner_url", "overlay_url"] {
        if let Some(value) = data.get(key) {
            let url = profile_image_url(value, key)?;
            existing.insert(
                key.into(),
                if url.is_empty() {
                    serde_json::Value::Null
                } else {
                    url.into()
                },
            );
        }
    }
    for (key, min, max) in [
        ("overlay_scale", 0.5, 3.0),
        ("overlay_offset_x", -200.0, 200.0),
        ("overlay_offset_y", -200.0, 200.0),
    ] {
        if let Some(value) = data.get(key) {
            let number = value
                .as_f64()
                .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
                .filter(|number| number.is_finite())
                .ok_or_else(|| format!("{key} must be a finite number"))?;
            existing.insert(key.into(), serde_json::json!(number.clamp(min, max)));
        }
    }
    Ok(existing)
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/me", axum::routing::get(get_current_user))
        // Accept PUT, POST, and GET — frontend uses GET for load, PUT/POST for save
        .route(
            "/settings",
            axum::routing::get(get_settings)
                .put(update_settings)
                .post(update_settings),
        )
        .route("/profile/{id}", axum::routing::get(get_user_profile))
        .route(
            "/profile/{id}/page",
            axum::routing::get(super::profile_page::read_page).delete(super::profile_page::remove_page),
        )
        .route(
            "/layout",
            axum::routing::get(get_layout)
                .put(save_layout)
                .post(save_layout),
        )
        .route("/theme", axum::routing::get(get_theme).post(save_theme))
        .route("/theme/reset", axum::routing::post(reset_theme))
        .route(
            "/profile-media",
            axum::routing::get(get_profile_media).post(save_profile_media),
        )
        .with_state(state)
}

/// Current user response. Includes private account fields for the authenticated user.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UserResponse {
    user_id: i64,
    username: String,
    email: Option<String>,
    is_guest: bool,
    /// True when the account is a bot service account (BOT badge).
    is_bot: bool,
    created_at: i64,
    is_owner: bool,
}

/// Public profile response for looking up another user.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicUserProfileResponse {
    user_id: i64,
    username: String,
    handle: Option<String>,
    color: Option<String>,
    display_name: Option<String>,
    avatar_url: Option<String>,
    status_message: Option<String>,
    /// True when the account is a bot service account (BOT badge).
    is_bot: bool,
    created_at: i64,
}

/// Convert WDB User micros timestamp to milliseconds.
fn wdb_user_to_response(u: &wabidb::domain::User) -> (String, Option<String>, i64) {
    (
        u.username.clone(),
        u.handle.clone(),
        u.created_at_micros / 1000,
    )
}

/// Get current user profile
async fn get_current_user(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<UserResponse>> {
    if let Some(user) = state.wdb.get_user(auth.user_id as u64).await? {
        let (username, _handle, created_at_ms) = wdb_user_to_response(&user);
        let is_owner = *state.owner_user_id.read().await == Some(auth.user_id);
        let is_bot = state.is_bot_user(auth.user_id as u64).await;
        Ok(Json(UserResponse {
            user_id: auth.user_id,
            username,
            // The WDB User type has no `email` field. Frontend can fall
            // back to handle/display_name.
            email: None,
            is_guest: auth.is_guest,
            is_bot,
            created_at: created_at_ms,
            is_owner,
        }))
    } else {
        Ok(Json(UserResponse {
            user_id: auth.user_id,
            username: auth.username,
            email: None,
            is_guest: auth.is_guest,
            is_bot: false,
            created_at: 0,
            is_owner: false,
        }))
    }
}

/// Get user settings
async fn get_settings(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>> {
    if let Some(user) = state.wdb.get_user(auth.user_id as u64).await? {
        let stored = state.wdb.get_user_layout(auth.user_id as u64).await?;
        let theme = stored
            .and_then(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json).ok())
            .and_then(|root| {
                root.get("theme")
                    .and_then(|theme| theme.get("theme_id"))
                    .cloned()
            });
        Ok(Json(serde_json::json!({
            "displayName": user.username,
            "avatarUrl": user.profile_picture,
            "statusMessage": user.status_message,
            "bio": user.bio,
            "usernameFont": user.username_font.and_then(|font| serde_json::from_str::<serde_json::Value>(&font).ok()),
            "theme": theme,
            "color": user.color,
            "handle": user.handle,
        })))
    } else {
        Ok(Json(serde_json::json!({})))
    }
}

/// Update settings request
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateSettingsRequest {
    display_name: Option<String>,
    avatar_url: Option<String>,
    status_message: Option<String>,
    theme: Option<String>,
}

/// Update user settings
async fn update_settings(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateSettingsRequest>,
) -> Result<Json<serde_json::Value>> {
    // The trigger rule matches a bot's name, so the bot must not choose it;
    // its owner names it.
    if auth.is_bot && req.display_name.is_some() {
        return Err(AppError::Forbidden(
            "A bot cannot rename itself; the server owner names bots".into(),
        ));
    }
    let mut data = serde_json::Map::new();
    if let Some(value) = req.display_name {
        data.insert("username".into(), value.into());
    }
    if let Some(value) = req.avatar_url {
        data.insert("profilePicture".into(), value.into());
    }
    if let Some(value) = req.status_message {
        data.insert("statusMessage".into(), value.into());
    }
    if auth.is_guest
        && sets_profile_image(&serde_json::Value::Object(data.clone()), &["profilePicture"])
        && !state.guest_media_policy().await.images_allowed
    {
        return Err(AppError::Forbidden(GUEST_IMAGES_REFUSED.into()));
    }
    let current = match data.contains_key("username") {
        true => state.wdb.get_user(auth.user_id as u64).await?,
        false => None,
    };
    let patch = profile_user_patch(
        &serde_json::Value::Object(data.clone()),
        current.as_ref().map(|user| user.username.as_str()),
    )
    .map_err(AppError::BadRequest)?;
    let theme_patch = if let Some(theme) = req.theme {
        let theme =
            profile_text(&theme.into(), "theme", 128, false).map_err(AppError::BadRequest)?;
        let stored = state.wdb.get_user_layout(auth.user_id as u64).await?;
        let root = stored
            .map(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json))
            .transpose()
            .map_err(|_| AppError::BadRequest("stored settings are invalid".into()))?
            .unwrap_or_else(|| serde_json::json!({}));
        let mut existing_theme = root
            .get("theme")
            .and_then(serde_json::Value::as_object)
            .cloned()
            .unwrap_or_default();
        existing_theme.insert("theme_id".into(), theme.into());
        Some(merge_user_container(
            root,
            "theme",
            serde_json::Value::Object(existing_theme),
        ))
    } else {
        None
    };
    if !data.is_empty() {
        if patch.username.is_some() {
            state.sync_name_rule().await;
        }
        crate::writing_limits::admit_profile(&state, auth.user_id).await?;
        let renamed = patch.username.clone();
        state.wdb.update_user(auth.user_id as u64, patch).await?;
        if let Some(name) = renamed {
            crate::socketio::name_changed(&state, auth.user_id, &name).await;
        }
    }
    if let Some(root) = theme_patch {
        store_settings(&state, auth.user_id, &root.to_string()).await?;
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// Get a public-safe user profile by ID. To a guest, somebody it shares no
/// joined room with is answered like an account that does not exist.
async fn get_user_profile(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> Result<Json<PublicUserProfileResponse>> {
    let hidden = crate::guest_visibility::is_guest_viewer(&state, auth.user_id, auth.is_guest).await
        && !crate::guest_visibility::guest_sees(&state, auth.user_id, id).await?;
    if let Some(user) = state.wdb.get_user(id as u64).await?.filter(|_| !hidden) {
        let (username, _handle, created_at_ms) = wdb_user_to_response(&user);
        let is_bot = state.is_bot_user(id as u64).await;
        let avatar_url = if user.password_hash.is_empty() {
            state.guest_media_policy().await.picture(user.profile_picture)
        } else {
            user.profile_picture
        };
        Ok(Json(PublicUserProfileResponse {
            user_id: id,
            username: username.clone(),
            handle: user.handle,
            color: Some(user.color),
            display_name: Some(username),
            avatar_url,
            status_message: user.status_message,
            is_bot,
            created_at: created_at_ms,
        }))
    } else {
        Err(AppError::NotFound(format!("User {} not found", id)))
    }
}

/// Store layout, theme and profile page of an account, which are one record.
pub(crate) async fn store_settings(state: &AppState, user_id: i64, json: &str) -> Result<()> {
    crate::writing_limits::admit_settings(state, user_id, json.len()).await?;
    Ok(state.wdb.upsert_user_layout(user_id as u64, json).await?)
}

// GET /api/user/layout
async fn get_layout(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>> {
    let layout = state.wdb.get_user_layout(auth.user_id as u64).await?;
    match layout {
        Some(record) => Ok(Json(serde_json::json!({
            "layoutJson": record.layout_json,
            "updatedAt": record.updated_at_micros,
        }))),
        None => Ok(Json(
            serde_json::json!({ "layoutJson": null, "updatedAt": null }),
        )),
    }
}

// PUT /api/user/layout
async fn save_layout(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(body): Json<SaveLayoutRequest>,
) -> Result<Json<serde_json::Value>> {
    // Validate JSON before persisting
    let mut parsed: serde_json::Value = serde_json::from_str(&body.layout_json)
        .map_err(|e| AppError::BadRequest(format!("invalid layout JSON: {e}")))?;

    // Only allow known layout keys so users can't stash arbitrary data.
    // The layoutJson container holds docking layout (`layout`), theme (`theme`),
    // rail chrome (`railDensity`/`railSide`) and profile media
    // (`profile_media` — written by save_profile_media/presence.rs).
    validate_layout_keys(&parsed)?;

    // `profile_media` is server-owned: only save_profile_media and the socket
    // update-profile path write it, through profile_image_url. Clients PUT the
    // container back with that slot unchanged, so keep the stored value and
    // ignore whatever the body carries there.
    let layout_json = match parsed.as_object_mut() {
        Some(object) => {
            let stored_media = state
                .wdb
                .get_user_layout(auth.user_id as u64)
                .await?
                .and_then(|record| {
                    serde_json::from_str::<serde_json::Value>(&record.layout_json).ok()
                })
                .and_then(|root| root.get("profile_media").cloned());
            match stored_media {
                Some(serde_json::Value::Object(media)) => object.insert(
                    "profile_media".into(),
                    serde_json::Value::Object(sanitize_stored_profile_media(media)),
                ),
                Some(media) => object.insert("profile_media".into(), media),
                None => object.remove("profile_media"),
            };
            serde_json::to_string(&parsed)
                .map_err(|error| AppError::BadRequest(error.to_string()))?
        }
        None => body.layout_json,
    };

    store_settings(&state, auth.user_id, &layout_json).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveLayoutRequest {
    /// Clients send camelCase `layoutJson` (layoutPersistence.ts /
    /// railLayout.ts). The original snake_case field rejected every PUT with
    /// a 422 ("[Docking] Layout save failed: HTTP error", 2026-08-27 report)
    /// — accept the camelCase name, keep the snake alias for API symmetry.
    #[serde(rename = "layoutJson", alias = "layout_json")]
    layout_json: String,
}

/// Top-level keys allowed inside the shared layoutJson container.
/// Must include every slot the server's own writers store
/// (save_profile_media / socketio presence both persist `profile_media`).
fn validate_layout_keys(parsed: &serde_json::Value) -> Result<()> {
    const ALLOWED_KEYS: [&str; 6] = [
        "layout",
        "theme",
        "railDensity",
        "railSide",
        "profile_media",
        "background_image",
    ];
    if let Some(obj) = parsed.as_object() {
        for key in obj.keys() {
            if !ALLOWED_KEYS.contains(&key.as_str()) {
                return Err(AppError::BadRequest(format!("unknown layout key: {key}")));
            }
        }
    }
    Ok(())
}

const DEFAULT_THEME_JSON: &str = r#"{
    "theme_id": "dark",
    "custom_theme": null,
    "uniform_font_enabled": 0,
    "uniform_font_family": null,
    "uniform_font_size": null,
    "uniform_font_weight": null,
    "uniform_font_style": null
}"#;

async fn get_theme(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>> {
    let stored = state.wdb.get_user_layout(auth.user_id as u64).await?;
    let container: Option<serde_json::Value> = stored
        .and_then(|layout| serde_json::from_str::<serde_json::Value>(&layout.layout_json).ok());
    let top_level_bg = container
        .as_ref()
        .and_then(|value| value.as_object())
        .and_then(|map| map.get("background_image"))
        .cloned();
    let mut value = container
        .and_then(|value| value.get("theme").cloned().or(Some(value)))
        .unwrap_or_else(|| serde_json::from_str(DEFAULT_THEME_JSON).expect("valid default theme"));
    // Theme-agnostic background: stored at the container top level so it
    // applies under any theme. Merge it into the response so old and new
    // clients can read it without a second roundtrip.
    if let Some(bg) = top_level_bg {
        if let Some(obj) = value.as_object_mut() {
            obj.insert("background_image".to_string(), bg);
        }
    }
    Ok(Json(value))
}

async fn save_theme(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    let object = body
        .as_object()
        .ok_or_else(|| AppError::BadRequest("theme preferences must be a JSON object".into()))?;
    let allowed = [
        "theme_id",
        "custom_theme",
        "uniform_font_enabled",
        "uniform_font_family",
        "uniform_font_size",
        "uniform_font_weight",
        "uniform_font_style",
        "theme_ambient",
        "background_image",
    ];
    let filtered = object
        .iter()
        .filter(|(key, _)| allowed.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<serde_json::Map<_, _>>();
    // Theme-agnostic background: `background_image` lives at the container top
    // level (applies under any theme), NOT inside the `theme` sub-object.
    // Everything else stays inside `theme` as before.
    let background_image = filtered.get("background_image").cloned();
    let mut theme_map = filtered.clone();
    theme_map.remove("background_image");
    let theme = serde_json::Value::Object(theme_map.clone());
    let layout = state.wdb.get_user_layout(auth.user_id as u64).await?;
    let layout_value = layout
        .and_then(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    // Merge INTO the existing container instead of rebuilding it: the same
    // container holds railDensity/railSide (and future slots) — a bare
    // {layout, theme} rebuild silently dropped them, the exact clobber class
    // mergeIntoServerContainer guards against client-side.
    let mut combined = match layout_value {
        serde_json::Value::Object(map) => map,
        // Legacy pre-container payloads (raw dock layout without keys) move
        // under `layout` so the container shape stays normalized.
        other => {
            let mut map = serde_json::Map::new();
            if !other.is_null() {
                map.insert("layout".to_string(), other);
            }
            map
        }
    };
    // Only touch the `theme` sub-object when the request actually carries
    // theme keys: a background-only save ({background_image: {...}} alone)
    // must leave theme_id/custom_theme untouched.
    if !theme_map.is_empty() {
        combined.insert("theme".to_string(), theme);
    }
    // Top-level background: present (object) sets it, explicit null clears it.
    if let Some(bg) = background_image {
        combined.insert("background_image".to_string(), bg);
    }
    let json = serde_json::to_string(&serde_json::Value::Object(combined))
        .map_err(|error| AppError::BadRequest(format!("invalid theme preferences: {error}")))?;
    store_settings(&state, auth.user_id, &json).await?;
    Ok(Json(serde_json::Value::Object(filtered)))
}

async fn reset_theme(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>> {
    let layout = state.wdb.get_user_layout(auth.user_id as u64).await?;
    let root = layout
        .map(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json))
        .transpose()
        .map_err(|_| AppError::BadRequest("stored settings are invalid".into()))?
        .unwrap_or_else(|| serde_json::json!({}));
    let combined = merge_user_container(
        root,
        "theme",
        serde_json::from_str(DEFAULT_THEME_JSON).expect("valid default theme"),
    );
    let json = serde_json::to_string(&combined).map_err(|error| AppError::BadRequest(error.to_string()))?;
    store_settings(&state, auth.user_id, &json).await?;
    Ok(Json(
        serde_json::from_str(DEFAULT_THEME_JSON).expect("valid default theme"),
    ))
}

async fn get_profile_media(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>> {
    let stored = state.wdb.get_user_layout(auth.user_id as u64).await?;
    let media = stored
        .and_then(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json).ok())
        .and_then(|value| value.get("profile_media").cloned())
        .unwrap_or_else(|| serde_json::json!({}));
    Ok(Json(media))
}

async fn save_profile_media(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(media): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    let media = media
        .as_object()
        .ok_or_else(|| AppError::BadRequest("profile media must be a JSON object".into()))?;
    if auth.is_guest
        && sets_profile_image(&serde_json::Value::Object(media.clone()), &["banner_url", "overlay_url"])
        && !state.guest_media_policy().await.images_allowed
    {
        return Err(AppError::Forbidden(GUEST_IMAGES_REFUSED.into()));
    }
    let existing = state.wdb.get_user_layout(auth.user_id as u64).await?;
    let root = existing
        .map(|record| serde_json::from_str::<serde_json::Value>(&record.layout_json))
        .transpose()
        .map_err(|_| AppError::BadRequest("stored settings are invalid".into()))?
        .unwrap_or_else(|| serde_json::json!({}));
    let existing_media = root
        .get("profile_media")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .map(sanitize_stored_profile_media)
        .unwrap_or_default();
    let saved_media =
        profile_media_patch(&serde_json::Value::Object(media.clone()), existing_media)
            .map_err(AppError::BadRequest)?;
    let combined = merge_user_container(
        root,
        "profile_media",
        serde_json::Value::Object(saved_media.clone()),
    );
    let serialized = serde_json::to_string(&combined)
        .map_err(|error| AppError::BadRequest(error.to_string()))?;
    store_settings(&state, auth.user_id, &serialized).await?;
    Ok(Json(serde_json::Value::Object(saved_media)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: the frontend PUTs `{ layoutJson: "..." }` (camelCase).
    /// Without `rename_all = "camelCase"` serde expected `layout_json`,
    /// extraction failed, and Axum returned 422 before the handler ran.
    #[test]
    fn save_layout_request_accepts_camel_case_body() {
        let body = r#"{ "layoutJson": "{\"layout\":{}}" }"#;
        let req: SaveLayoutRequest =
            serde_json::from_str(body).expect("camelCase layoutJson must deserialize");
        assert_eq!(req.layout_json, r#"{"layout":{}}"#);
    }

    /// The GET-merge-PUT writers forward every existing container slot, so
    /// the whitelist must accept all server-written keys — including
    /// profile_media (banners/overlays) or saves 400 for those users.
    #[test]
    fn validate_layout_keys_accepts_full_container_and_rejects_unknown() {
        let full: serde_json::Value = serde_json::from_str(
            r#"{ "layout": {}, "theme": {}, "railDensity": "cozy", "railSide": "left", "profile_media": {"banner_url": null} }"#,
        )
        .unwrap();
        assert!(validate_layout_keys(&full).is_ok());

        let unknown: serde_json::Value =
            serde_json::from_str(r#"{ "layout": {}, "arbitrary": 1 }"#).unwrap();
        assert!(validate_layout_keys(&unknown).is_err());
    }
}
