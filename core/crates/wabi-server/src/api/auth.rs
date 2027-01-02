//! Authentication routes
//!
//! Implements:
//! - POST /api/auth/register
//! - POST /api/auth/login
//! - POST /api/auth/guest

use axum::{
    extract::{ConnectInfo, State},
    Json, Router,
};
use chrono::{Duration, Utc};
use jsonwebtoken::{encode, EncodingKey, Header};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth_extractor::{decode_token, AuthUser};
use crate::error::{AppError, Result};
use crate::state::AppState;
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

pub(crate) fn load_auth_policy(state: &AppState) -> Result<Value> {
    let path = std::path::Path::new(&state.config.data_dir).join("admin_policies.json");
    let policy = match std::fs::read(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => {
            return Err(AppError::Internal(format!(
                "Cannot read admission policy: {error}"
            )))
        }
        Ok(bytes) => {
            let map: serde_json::Map<String, Value> =
                serde_json::from_slice(&bytes).map_err(|_| {
                    AppError::Internal("Admission policy is damaged; access refused".into())
                })?;
            map.get("auth_policy").cloned().unwrap_or_else(|| json!({}))
        }
    };
    if !policy.is_object() {
        return Err(AppError::Internal("Invalid admission policy".into()));
    }
    // A malformed boolean/mode must never be treated as an open policy.
    for key in ["allowRegister", "allowGuest"] {
        if policy.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err(AppError::Internal("Invalid admission policy".into()));
        }
    }
    if policy.get("mode").is_some_and(|value| {
        !matches!(
            value.as_str(),
            Some("open" | "invite" | "closed" | "verified")
        )
    }) {
        return Err(AppError::Internal("Invalid admission policy".into()));
    }
    if policy.get("mode").and_then(Value::as_str) == Some("verified")
        || policy.get("emailVerifyRequired").and_then(Value::as_bool) == Some(true)
    {
        return Err(AppError::Forbidden(
            "Email verification is not implemented; choose open, invite, or closed admission".into(),
        ));
    }
    Ok(policy)
}

/// What the saved join setting asks of somebody who registers. Raid mode asks
/// for an invitation on top of it (`server_center::raid_mode_active`).
pub(crate) struct SignUpRule {
    pub closed: bool,
    /// The setting asks for an invitation.
    pub invite: bool,
    /// So does a server hosted by the desktop app, whatever is saved.
    pub desktop: bool,
}

pub(crate) fn sign_up_rule(state: &AppState) -> Result<SignUpRule> {
    let policy = load_auth_policy(state)?;
    let mode = policy.get("mode").and_then(Value::as_str);
    Ok(SignUpRule {
        closed: mode == Some("closed") || policy.get("allowRegister").and_then(Value::as_bool) == Some(false),
        invite: mode == Some("invite"),
        desktop: state.desktop_bootstrap_token.is_some(),
    })
}

fn authorize_bootstrap(state: &AppState, headers: &axum::http::HeaderMap) -> Result<()> {
    if let Some(expected) = &state.desktop_bootstrap_token {
        let actual = headers
            .get("x-wabi-bootstrap-token")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        let matches = actual.len() == expected.len()
            && actual
                .bytes()
                .zip(expected.bytes())
                .fold(0_u8, |diff, (a, b)| diff | (a ^ b))
                == 0;
        if !matches {
            return Err(AppError::Forbidden(
                "Create the first owner from the desktop hosting screen".into(),
            ));
        }
    }
    Ok(())
}

/// Create auth router
pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/register", axum::routing::post(handle_register))
        .route("/login", axum::routing::post(handle_login))
        .route("/guest", axum::routing::post(handle_guest))
        .route("/keep-place", axum::routing::post(handle_keep_place))
        .route("/logout", axum::routing::post(handle_logout))
        .route("/refresh", axum::routing::post(handle_refresh))
        .route("/recover", axum::routing::post(handle_recover))
        .route(
            "/change-password",
            axum::routing::post(handle_change_password),
        )
        .route("/stepup", axum::routing::post(handle_stepup))
        .route(
            "/turn-credentials",
            axum::routing::post(handle_turn_credentials),
        )
        .with_state(state)
}

/// Registration request
#[derive(Debug, Deserialize)]
struct RegisterRequest {
    username: String,
    #[allow(dead_code)]
    email: Option<String>,
    password: String,
    handle: Option<String>,
    #[serde(rename = "inviteToken")]
    invite_token: Option<String>,
    #[serde(rename = "communityName")]
    community_name: Option<String>,
    #[serde(rename = "starterChannels")]
    starter_channels: Option<Vec<StarterChannelRequest>>,
    /// During owner setup: how long rooms keep messages, as in Admin › Privacy.
    /// It counts for the starter rooms and for every room made later.
    #[serde(rename = "defaultRetention")]
    default_retention: Option<String>,
    /// During owner setup: who may join from now on, as in Admin › Who can join.
    /// Saved before the account is there. Without it a new server is open to
    /// everybody until the owner's next request.
    #[serde(rename = "whoCanJoin")]
    who_can_join: Option<super::admin::AuthPolicy>,
}

#[derive(Debug, Deserialize)]
struct StarterChannelRequest { name: String, kind: String }

/// Auth user profile — matches frontend AuthUserProfile contract
#[derive(Debug, Serialize)]
struct AuthUserProfile {
    id: i64,
    username: String,
    handle: Option<String>,
    color: String,
    #[serde(rename = "isRegistered")]
    is_registered: bool,
}

/// Auth response — matches frontend AuthResponse contract.
/// COMPAT: the frontend (`shared/userContracts.ts`) reads `token`; it is an
/// exact alias of `access_token` until the silent-refresh migration (card A2)
/// moves consumers onto accessToken/refreshToken.
#[derive(Debug, Serialize)]
struct AuthResponse {
    #[serde(rename = "accessToken")]
    access_token: String,
    #[serde(rename = "refreshToken")]
    refresh_token: String,
    /// Backward-compat alias of `access_token`. Serialized as `"token"`.
    #[serde(rename = "token")]
    compat_token: String,
    #[serde(rename = "mustChangePassword")]
    must_change_password: bool,
    /// `{"at": <ms>}` when staff reset this account's password and the member
    /// has not set their own since (question 10); null otherwise. Sent only on
    /// password sign-in; older clients ignore it.
    #[serde(rename = "staffPasswordReset")]
    staff_password_reset: Option<Value>,
    /// Counts this device on its own at its next sign-in (device_proof.rs).
    /// Null for guests; older clients ignore it.
    #[serde(rename = "deviceProof")]
    device_proof: Option<String>,
    user: AuthUserProfile,
}

impl AuthResponse {
    fn new(
        access_token: String,
        refresh_token: String,
        must_change_password: bool,
        user: AuthUserProfile,
    ) -> Self {
        let compat_token = access_token.clone();
        Self {
            access_token,
            refresh_token,
            compat_token,
            must_change_password,
            staff_password_reset: None,
            device_proof: None,
            user,
        }
    }

    fn for_known_device(mut self, state: &AppState) -> Self {
        self.device_proof =
            crate::device_proof::for_session(&state.config.jwt_secret, &self.access_token);
        self
    }
}

/// bcrypt only uses the first 72 input bytes. Reject new credentials that
/// would silently ignore a suffix; legacy verification remains compatible.
pub(crate) fn validate_new_password(password: &str) -> Result<()> {
    if password.len() < 6 {
        return Err(AppError::BadRequest("Password must be at least 6 characters".into()));
    }
    if password.len() > 72 {
        return Err(AppError::BadRequest("Password must be at most 72 UTF-8 bytes".into()));
    }
    Ok(())
}

/// A chosen handle: one leading '@' dropped, lowercased, then
/// `[a-z][a-z0-9_]{1,31}` (the rule the sign-up form already applies).
fn account_handle(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let handle = trimmed.strip_prefix('@').unwrap_or(trimmed).to_lowercase();
    let mut chars = handle.chars();
    let well_formed = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && (2..=32).contains(&handle.len())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if !well_formed {
        return Err(AppError::BadRequest(
            "Handle must be 2-32 lowercase letters, digits or _".into(),
        ));
    }
    Ok(handle)
}

/// Refuse a name for a new account that is taken, or looks like another account's
/// name while the owner's rule against that is on. In the words people know from
/// registration.
pub(super) async fn refuse_taken_names(state: &AppState, names: &[(&str, &str)]) -> Result<()> {
    refuse_taken_names_but(state, None, names).await
}

/// The same for a new name of an account there is: its own names are free to it.
pub(super) async fn refuse_taken_names_but(state: &AppState, renamed: Option<u64>, names: &[(&str, &str)]) -> Result<()> {
    state.sync_name_rule().await;
    let rule = state.wdb.name_rule()?;
    let mut accounts = state.wdb.list_users().await?;
    accounts.retain(|user| Some(user.user_id) != renamed);
    for (name, field) in names {
        use wabidb::projections::users::Clash;
        let clashes: Vec<Clash> = accounts
            .iter()
            .flat_map(|user| {
                std::iter::once(user.username.as_str())
                    .chain(user.handle.as_deref())
                    .filter_map(|other| rule.clash(name, user.user_id, &user.username, other))
            })
            .collect();
        // Relaxed, only the owner's and the service bot's names still refuse a
        // look-alike. It is answered like a copy, so it does not say so.
        if clashes.contains(&Clash::Exact) || (rule.relaxed() && !clashes.is_empty()) {
            return Err(AppError::BadRequest(format!("{field} already taken")));
        }
        if !clashes.is_empty() {
            return Err(AppError::BadRequest(format!(
                "{field} looks too much like another account's name"
            )));
        }
    }
    Ok(())
}

/// Whether somebody came through the door for invitations. It is for
/// invitations only, also where anybody may sign up.
fn came_through_the_invited_door(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: &std::net::SocketAddr,
    has_invitation: bool,
) -> Result<bool> {
    let invited = state.tailcat.came_invited(headers, peer);
    if invited && !has_invitation {
        return Err(AppError::Forbidden("An invite is required to register on this server".into()));
    }
    Ok(invited)
}

/// The join rules of this moment, for a new account and for a guest who stays.
fn new_members_get_in(state: &AppState, has_invitation: bool) -> Result<()> {
    let rule = sign_up_rule(state)?;
    if state.seen_files.is_waiting() {
        return Err(AppError::Forbidden(crate::seen_files::NOBODY_JOINS.into()));
    }
    if crate::api::server_center::raid_mode_active(&state.config.data_dir)? && !has_invitation {
        return Err(AppError::Forbidden("New registrations temporarily require an invitation while raid mode is active".into()));
    }
    if rule.closed {
        return Err(AppError::Forbidden(
            "Registration is closed on this server".into(),
        ));
    }
    if (rule.desktop || rule.invite) && !has_invitation {
        return Err(AppError::Forbidden(
            "An invite is required to register on this server".into(),
        ));
    }
    Ok(())
}

/// Count one try to become a member. Returns the count to give back when the
/// server was too busy to take it (`give_back_the_count`).
async fn count_new_member(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    peer: std::net::SocketAddr,
    invite_token: Option<&str>,
    invited: bool,
) -> Result<Option<String>> {
    // A class or an office comes from one address, all within minutes. Who has
    // a good link for a group is counted by that link instead, which lets in
    // only so many people anyway.
    let group = match invite_token {
        Some(token) => {
            let _grants_guard = super::invites::GRANTS.lock().await;
            match super::invites::find(&state.config.data_dir, token)? {
                // Through the door for invitations everybody seems to come from one place too.
                Some(link) if (link.uses > 1 || invited) && state.is_owner(link.made_by).await => Some(link),
                _ => None,
            }
        }
        None => None,
    };
    let (key, most) = match &group {
        Some(link) => (format!("link:{}", link.id), link.uses.min(super::invites::MAX_USES).saturating_mul(3).max(if invited { 10 } else { 0 })),
        None => (crate::login_guard::Source::home(state, headers, peer), 10),
    };
    let now = chrono::Utc::now().timestamp();
    let mut limiter = state.registration_rate_limiter.write().await;
    limiter.retain(|_, (_, started)| now.saturating_sub(*started) < 3600);
    if limiter.len() >= 10_000 { return Err(AppError::Forbidden("Registration is busy; try again later".into())); }
    let (count, _) = limiter.entry(key.clone()).or_insert((0, now));
    *count = count.saturating_add(1);
    if *count > most { return Err(AppError::Forbidden("Too many registration attempts. Try again later".into())); }
    Ok(group.map(|_| key))
}

/// A whole class at once can be more than the server takes at that moment. They
/// are asked to try again, which must not use up the link's allowance.
async fn give_back_the_count(state: &AppState, key: Option<String>) {
    let Some(key) = key else { return };
    if let Some((count, _)) = state.registration_rate_limiter.write().await.get_mut(&key) { *count = count.saturating_sub(1); }
}

/// The invitation's id and its role, if it lets somebody in now. Caller holds GRANTS.
async fn usable_invitation(state: &Arc<AppState>, token: &str) -> Result<(String, Option<String>)> {
    // Only the owner makes invitations, and one of a former owner is worth
    // nothing. A handover ends them; this holds also when it could not.
    let link = match super::invites::find(&state.config.data_dir, token)? {
        Some(link) if state.is_owner(link.made_by).await => link,
        _ => return Err(super::invites::not_usable()),
    };
    // Its role was deleted: what the link was for is gone.
    if let Some(role) = &link.role_id {
        if !super::server_center::community_role_exists(state, role).await { return Err(super::invites::not_usable()); }
    }
    Ok((link.id, link.role_id))
}

/// Redeem once before the account is written. A failure can burn this place;
/// trying again must never reuse it after a crash. Caller holds GRANTS.
fn redeem(state: &AppState, token: Option<&str>, invitation: Option<&str>) -> Result<()> {
    let (Some(token), Some(invitation)) = (token, invitation) else { return Ok(()) };
    let spent = super::invites::consume(&state.config.data_dir, token)?;
    state.invite_door.used(invitation, spent);
    state.tailcat.invitations_changed();
    Ok(())
}

async fn give_the_role_of_an_invitation(state: &Arc<AppState>, user_id: i64, role: Option<String>) {
    let Some(role) = role else { return };
    // Without it they are a member like any other, whom staff can still give the role.
    if let Err((_, reason)) = super::server_center::give_invited_role(state, user_id, &role).await {
        tracing::warn!(user_id, reason, "the role of an invitation could not be given");
    }
}

/// Register a new user
async fn handle_register(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<AuthResponse>> {
    let invited = came_through_the_invited_door(&state, &headers, &peer, req.invite_token.is_some())?;
    // Fresh-server setup window: exactly one account (the owner) may be
    // created, serialized under the setup lock so concurrent first
    // registrations can't interleave with the claim. The claim ignores the
    // auth policy — the owner account is bootstrap, not a join.
    let _setup_guard = if state.needs_setup().await {
        authorize_bootstrap(&state, &headers)?;
        if req.invite_token.is_some() {
            return Err(AppError::Forbidden(
                "An invitation cannot claim an unconfigured server".into(),
            ));
        }
        let guard = state.setup_claim_lock.lock().await;
        if !state.needs_setup().await {
            return Err(AppError::Conflict(
                "Owner already claimed on this fresh server; registration now follows the server's auth policy".into(),
            ));
        }
        Some(guard)
    } else {
        new_members_get_in(&state, req.invite_token.is_some())?;
        None
    };
    let username = crate::api::user::account_username(&req.username).map_err(AppError::BadRequest)?;
    let handle = match req.handle.as_deref() {
        Some(raw) => account_handle(raw)?,
        None => username.to_lowercase(),
    };
    validate_new_password(&req.password)?;

    if let Some(name) = &req.community_name {
        if _setup_guard.is_none() {
            return Err(AppError::BadRequest(
                "Community name is only accepted during owner setup".into(),
            ));
        }
        if name.trim().is_empty() || name.trim().chars().count() > 80 {
            return Err(AppError::BadRequest(
                "Community name must be 1–80 characters".into(),
            ));
        }
    }
    let starter_channels = if let Some(requested) = &req.starter_channels {
        if _setup_guard.is_none() {
            return Err(AppError::BadRequest("Starter channels are only chosen during owner setup".into()));
        }
        if requested.len() > 12 {
            return Err(AppError::BadRequest("Choose at most 12 starter channels".into()));
        }
        let mut channels = Vec::with_capacity(requested.len());
        for channel in requested {
            let name = channel.name.trim();
            if name.is_empty() || name.chars().count() > 40 || name.contains(['|', '\n', '\r']) {
                return Err(AppError::BadRequest("Starter channel names must be 1–40 characters".into()));
            }
            let kind = match channel.kind.as_str() {
                "text" => wabidb::domain::ChannelKind::Text,
                "voice" => wabidb::domain::ChannelKind::Voice,
                _ => return Err(AppError::BadRequest("Starter channels must be text or voice".into())),
            };
            channels.push((name.to_string(), kind));
        }
        channels
    } else {
        vec![("general".into(), wabidb::domain::ChannelKind::Text), ("general".into(), wabidb::domain::ChannelKind::Voice)]
    };

    if let Some(label) = &req.default_retention {
        if _setup_guard.is_none() {
            return Err(AppError::BadRequest("How long messages are kept is only chosen here during owner setup".into()));
        }
        if !super::server_center::is_default_retention(label) {
            return Err(AppError::BadRequest("Unknown default retention value".into()));
        }
    }
    if let Some(policy) = &req.who_can_join {
        if _setup_guard.is_none() {
            return Err(AppError::BadRequest("Who may join is only chosen here during owner setup".into()));
        }
        super::admin::check_auth_policy(policy).map_err(|reason| AppError::BadRequest(reason.into()))?;
    }

    let mut group_key = None;
    if _setup_guard.is_none() {
        group_key = count_new_member(&state, &headers, peer, req.invite_token.as_deref(), invited).await?;
    }

    // Validate bootstrap defaults before creating/claiming the owner account.
    let bootstrap_retention = if _setup_guard.is_some() {
        load_auth_policy(&state)?;
        crate::api::retention_policy::all(&state.config.data_dir)?;
        let saved = crate::api::server_center::privacy_default_retention(&state.config.data_dir)?;
        Some(req.default_retention.clone().unwrap_or(saved))
    } else {
        None
    };

    // IP deny entries are not enforced here: the peer may be a shared tunnel
    // or reverse proxy. Account bans and bounded creation attempts are the
    // current admission controls until trusted client-address semantics exist.

    let source = crate::login_guard::Source::of(&state, &headers, peer);
    let password_hash = match hash_password(&state, &state.login_guard.stranger(&source, &username), req.password).await {
        Ok(hash) => hash,
        Err(error) => {
            give_back_the_count(&state, group_key).await;
            return Err(error);
        }
    };

    // Every registration, invited or not, holds GRANTS from the name checks
    // through account creation. Guest joins and bot creation take GRANTS
    // around their own create_user, so no new account can take the name in
    // between and burn the invitation. Renames of existing accounts do not
    // take GRANTS.
    let _grants_guard = super::invites::GRANTS.lock().await;
    // Asked before the names: where an invitation is needed, somebody without a
    // good one must not learn which names are taken.
    let (invitation, invited_role) = match req.invite_token.as_deref() {
        Some(token) => usable_invitation(&state, token).await.map(|(id, role)| (Some(id), role))?,
        None => (None, None),
    };
    let existing = state.wdb.get_user_by_username(&username).await?;
    if existing.is_some() {
        return Err(AppError::BadRequest("Username already taken".into()));
    }
    // Same rule as the WabiDB identity preflight, checked before an invite is
    // redeemed so a predictable name clash cannot burn the grant. The
    // preflight stays the authoritative check against concurrent admission.
    refuse_taken_names(&state, &[(&username, "Username"), (&handle, "Handle")]).await?;

    redeem(&state, req.invite_token.as_deref(), invitation.as_deref())?;

    if let Some(policy) = &req.who_can_join {
        super::admin::save_first_auth_policy(&state.config.data_dir, policy)
            .map_err(|error| AppError::Internal(format!("Cannot save who may join: {error}")))?;
    }

    if let Some(name) = req.community_name.as_deref() {
        super::admin::save_bootstrap_community_name(&state.config.data_dir, name.trim())
            .map_err(|error| AppError::Internal(format!("Cannot save community name: {error}")))?;
    }

    if let Some(label) = req.default_retention.as_deref() {
        super::server_center::save_first_default_retention(&state, label).await
            .map_err(|error| AppError::Internal(format!("Cannot save how long messages are kept: {error}")))?;
    }

    let user_id_u64 = state
        .wdb
        .create_user(&username, Some(&handle), &password_hash)
        .await?;
    let user_id = user_id_u64 as i64;
    if let Some(invitation) = &invitation {
        state.invite_door.joined(invitation, user_id);
        state.invite_notes.joined(invitation, user_id);
    }

    // First registrant on a fresh server automatically becomes the owner.
    let was_first = state
        .claim_ownership(user_id, &username)
        .await
        .map_err(|error| {
            AppError::Internal(format!(
                "Owner setup could not finish; stored data was preserved: {error}"
            ))
        })?;

    // Seed default channels on first-ever registration.
    if was_first {
        use wabidb::domain::MemberRole;
        let retention = bootstrap_retention.as_deref().unwrap_or("24h");
        // New servers use the server-level Reference Desk for arrival. Older
        // Reception channels remain valid and are not rewritten or deleted.
        for (name, kind) in &starter_channels {
            match state
                .wdb
                .create_channel(name, *kind, user_id as u64, false)
                .await
            {
                Ok(ch_id) => {
                    if let Err(e) = state
                        .wdb
                        .add_channel_member(&ch_id, user_id as u64, MemberRole::Owner)
                        .await
                    {
                        tracing::warn!(
                            "[setup] failed to add owner to default channel {ch_id}: {e}"
                        );
                    }
                    if let Err(error) =
                        crate::api::channels::apply_channel_retention(&state, &ch_id, retention)
                            .await
                    {
                        tracing::error!(channel_id = %ch_id, %error, "[setup] initial retention save failed; removing default channel");
                        if let Err(cleanup) = state.wdb.delete_channel(&ch_id, user_id as u64).await
                        {
                            tracing::error!(channel_id = %ch_id, %cleanup, "[setup] default channel cleanup failed");
                        }
                    }
                }
                Err(e) => tracing::warn!("[setup] failed to create default channel {name}: {e}"),
            }
        }
    }

    if was_first {
        // Without the mark the set-up does not open by itself; the owner still
        // finds it on the Rules overview.
        if let Err(error) = super::server_center::mark_owner_setup_pending(&state).await {
            tracing::warn!(%error, "the owner's first-time set-up could not be marked");
        }
    }
    if let Err(error) = super::server_center::mark_welcome_pending(&state, user_id).await {
        tracing::warn!(%error, user_id, "new member welcome marker could not be saved");
    }
    // The account is there: names and invitations are free again for others.
    drop(_grants_guard);
    give_the_role_of_an_invitation(&state, user_id, invited_role).await;

    let (access_token, refresh_token) =
        generate_account_jwts(&state, user_id, &username, false, None, None).await?;

    Ok(Json(AuthResponse::new(
        access_token,
        refresh_token,
        false,
        AuthUserProfile {
            id: user_id,
            username,
            handle: Some(handle),
            color: "#98D8C8".to_string(),
            is_registered: true,
        },
    )
    .for_known_device(&state)))
}

/// Login request
#[derive(Debug, Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
}

/// The account a typed name or handle means, or `None`.
///
/// The whole list is read whatever was typed, so the answer takes as long for a
/// name nobody has. In order: the name as typed (older accounts may carry outer
/// spaces), the trimmed name, the one name that counts as the same (keyboards
/// differ in the hidden marks they add to an emoji), then the permanent handle.
/// A handle that is also another account's name signs nobody in: the person
/// typing it may mean that name. New accounts cannot clash like this, older
/// ones can.
async fn account_for_sign_in(state: &AppState, typed: &str) -> Result<Option<wabidb::domain::User>> {
    use wabidb::projections::users::{names_clash, Clash, MAX_TYPED_NAME};
    if typed.len() > MAX_TYPED_NAME {
        return Ok(None);
    }
    let accounts = state.wdb.list_users().await
        .map_err(|e| AppError::Internal(format!("wdb list_users: {e}")))?;
    let trimmed = typed.trim();
    let handle = account_handle(typed).ok();
    // Keeps the comparison work the same when what was typed is no handle.
    let as_handle = handle.as_deref().unwrap_or(trimmed);
    let (as_typed, as_trimmed) = (typed.to_lowercase(), trimmed.to_lowercase());
    let (mut exact, mut trim, mut same, mut by_handle, mut like_handle) =
        (vec![], vec![], vec![], vec![], vec![]);
    for account in &accounts {
        let name = account.username.to_lowercase();
        if name == as_typed { exact.push(account); }
        if name == as_trimmed { trim.push(account); }
        if names_clash(&account.username, trimmed, false) == Some(Clash::Exact) { same.push(account); }
        if names_clash(&account.username, as_handle, false) == Some(Clash::Exact) { like_handle.push(account); }
        if handle.is_some() && account.handle.as_deref() == handle.as_deref()
            && can_sign_in(state, account).await
        {
            by_handle.push(account);
        }
    }
    for named in [&exact, &trim] {
        match named[..] {
            [] => {}
            [one] => return Ok(Some(one.clone())),
            _ => {
                tracing::error!("Two older accounts share one username; neither can sign in with it until an administrator repairs them");
                return Ok(None);
            }
        }
    }
    if let [one] = same[..] {
        return Ok(Some(one.clone()));
    }
    Ok(match by_handle[..] {
        [one] if like_handle.iter().all(|other| other.user_id == one.user_id) => Some(one.clone()),
        _ => None,
    })
}

/// Guests, bots and switched-off accounts have no password to sign in with.
async fn can_sign_in(state: &AppState, account: &wabidb::domain::User) -> bool {
    account.is_active
        && !account.password_hash.is_empty()
        && !state.bot_registry.is_bot(account.user_id).await
}

/// Check a password off the async threads. With no stored password, or a
/// weaker or damaged one, a wrong answer still costs one normal hash, so the
/// time says nothing about the account. The try counts from the moment its
/// turn comes; when that takes too long, nobody has learned anything.
async fn password_matches(
    attempt: &mut crate::login_guard::Attempt,
    password: String,
    stored: Option<String>,
) -> Result<bool> {
    let turn = attempt.turn().await.ok_or(AppError::PasswordChecksBusy)?;
    tokio::task::spawn_blocking(move || {
        // Kept until the work is done, also when the caller has left.
        let _turn = turn;
        let checked = stored.as_deref().and_then(|hash| {
            let cost = hash.split('$').nth(2)?.parse::<u32>().ok()?;
            Some((bcrypt::verify(&password, hash).ok()?, cost))
        });
        let spend = |cost| {
            let _ = std::hint::black_box(bcrypt::hash_with_salt(password.as_bytes(), cost, [0; 16]));
        };
        match checked {
            Some((true, _)) => return true,
            // Each step up doubles the work: c + c + (c+1) + ... = the normal cost.
            Some((false, cost)) => (cost..bcrypt::DEFAULT_COST).for_each(spend),
            None => spend(bcrypt::DEFAULT_COST),
        }
        false
    })
    .await
    .map_err(|_| AppError::Internal("Password check failed".into()))
}

/// Hash a new password, waiting for a turn like every password check.
async fn hash_password(
    state: &AppState,
    lane: &crate::login_guard::Lane,
    password: String,
) -> Result<String> {
    let turn = state.login_guard.turn(lane).await.ok_or(AppError::PasswordChecksBusy)?;
    tokio::task::spawn_blocking(move || {
        let _turn = turn;
        bcrypt::hash(password, bcrypt::DEFAULT_COST)
    })
    .await
    .map_err(|_| AppError::Internal("Password hashing failed".into()))?
    .map_err(AppError::from)
}

/// Who is asking, for the counts in `login_guard`. A request without a peer
/// address (only in tests) counts as one address.
struct Caller {
    headers: axum::http::HeaderMap,
    peer: std::net::SocketAddr,
}

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for Caller {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _: &S,
    ) -> std::result::Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<std::net::SocketAddr>>()
            .map_or_else(|| ([0, 0, 0, 0], 0).into(), |info| info.0);
        Ok(Self { headers: parts.headers.clone(), peer })
    }
}

impl Caller {
    fn source(&self, state: &AppState) -> crate::login_guard::Source {
        crate::login_guard::Source::of(state, &self.headers, self.peer)
    }
}

fn wait_for_password(wait: crate::login_guard::Wait) -> AppError {
    AppError::TooManyAttempts { seconds: wait.0 }
}

fn own_lane(state: &AppState, auth: &AuthUser) -> crate::login_guard::Lane {
    let sign_in = crate::state::RevocationStore::sign_in_of(&auth.jti);
    state.login_guard.sign_in(auth.user_id, sign_in)
}

/// Charge one try at the caller's own password to the sign-in it came with.
fn admit_own_password(state: &AppState, auth: &AuthUser) -> Result<crate::login_guard::Attempt> {
    state.login_guard.admit(own_lane(state, auth)).map_err(wait_for_password)
}

/// Login user
async fn handle_login(
    State(state): State<Arc<AppState>>,
    caller: Caller,
    Json(req): Json<LoginRequest>,
) -> Result<Json<AuthResponse>> {
    let guard = &state.login_guard;
    let as_stranger = || {
        guard
            .admit(guard.stranger(&caller.source(&state), &req.username))
            .map_err(wait_for_password)
    };
    let proofs = crate::device_proof::read(&state.config.jwt_secret, &caller.headers);
    // Without a device proof nothing is looked up before the count is checked.
    let counted = if proofs.is_empty() { Some(as_stranger()?) } else { None };
    let (account, authenticated_at, known_device) = {
        // Capture the password row and its revocation cut together. A reset
        // during password verification must not turn the old password proof
        // into a new session beyond that reset's cutoff.
        let revocations = state.revocations.read().await;
        let account = account_for_sign_in(&state, &req.username).await?;
        let user_id = account.as_ref().map_or(0, |account| account.user_id as i64);
        let watermark = revocations.account_watermark(user_id);
        // A password change or account sign-out makes older proofs void.
        let known_device = proofs.into_iter().find(|proof| {
            proof.user_id == user_id && proof.issued_at.max(0) as u64 >= watermark.1
        });
        (account, watermark, known_device)
    };
    let mut attempt = match counted {
        Some(attempt) => attempt,
        // A known device has its own count. When that is used up (somebody
        // else may hold a copy of the proof) the address count still serves.
        None => match known_device
            .and_then(|proof| guard.admit(guard.known_device(proof.user_id, &proof.sign_in)).ok())
        {
            Some(attempt) => attempt,
            None => as_stranger()?,
        },
    };

    // An unknown name, a guest, a bot and a switched-off account get the same
    // answer, after the same work, as a wrong password. So does staff at the door
    // for invitations: a stranger with one must not try the owner's password.
    let invited = state.tailcat.came_invited(&caller.headers, &caller.peer);
    let account = match account {
        Some(account) if can_sign_in(&state, &account).await
            && (!invited || state.staff_rank(account.user_id as i64).await == Some(0)) => Some(account),
        _ => None,
    };
    let stored = account.as_ref().map(|account| account.password_hash.clone());
    let matches = password_matches(&mut attempt, req.password, stored).await?;
    let Some(user_row) = account.filter(|_| matches) else {
        attempt.wrong();
        return Err(AppError::Unauthorized("Invalid username or password".into()));
    };
    attempt.right();
    let user_id = user_row.user_id as i64;

    // Check blacklist after successful auth
    if let Some(blacklist) = state.get_blacklist().await {
        if let Some(entry) = blacklist.is_user_banned(user_id).await {
            return Err(blacklist.refusal(format!("Account banned: {}. Contact server admin.", entry.reason)));
        }
    }

    let username = user_row.username.clone();
    let handle = user_row.handle.clone();
    let color = user_row.color.clone();

    // A successful password login means this account is allowed to hold a
    // session again. Clear any stale on-disk permanent-ban entry so a legacy
    // `users: [id]` in revocations.json cannot trap the user in a
    // login→401 bounce loop (2026-07-23 incident).
    state.clear_legacy_user_revocation(user_id).await?;

    let (access_token, refresh_token) =
        generate_account_jwts(&state, user_id, &username, false, Some(authenticated_at), None).await?;

    // Tell the member that staff reset their password, until they set their
    // own (question 10). A record that cannot be read is logged, not shown.
    let staff_password_reset =
        match super::staff_resets::open_notice(&state.config.data_dir, user_id).await {
            Ok(at) => at.map(|at| json!({ "at": at })),
            Err(error) => {
                tracing::error!("Cannot read staff password resets at sign-in: {error}");
                None
            }
        };

    let mut response = AuthResponse::new(
        access_token,
        refresh_token,
        false,
        AuthUserProfile {
            id: user_id,
            username,
            handle,
            color,
            is_registered: true,
        },
    )
    .for_known_device(&state);
    response.staff_password_reset = staff_password_reset;
    Ok(Json(response))
}

/// Guest login request
#[derive(Debug, Deserialize)]
struct GuestRequest {
    username: Option<String>,
}

/// Recovery request (owner lockout escape hatch)
#[derive(Debug, Deserialize)]
struct RecoverRequest {
    code: String,
    /// Left out by the sign-in page: the code alone says which account it is for.
    /// When it is sent it must be that account.
    #[serde(default, rename = "userId")]
    user_id: Option<i64>,
    /// For who lost the password. Without it the password stays as it is.
    #[serde(default, rename = "newPassword")]
    new_password: Option<String>,
}

/// How long after its expiry an access token can still end its own sign-in.
const SIGN_OUT_GRACE_SECONDS: i64 = 31 * 24 * 3600;

/// Logout — end the caller's sign-in (owner's fifth reply, answer 8).
///
/// A token that carries a sign-in id ends that whole sign-in: its refresh
/// token is refused and every socket opened from any of its tokens closes;
/// other sign-ins of the account are untouched. Such an access token may have
/// expired up to 31 days ago; that gives it no power but ending its own
/// sign-in. An older token without a sign-in id must still be valid and
/// revokes only itself, as before. 200 means the sign-in is ended; 401 means
/// nothing was ended.
async fn handle_logout(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Result<Json<Value>> {
    let header = headers
        .get(axum::http::header::AUTHORIZATION)
        .ok_or_else(|| AppError::Unauthorized("missing authorization header".into()))?
        .to_str()
        .map_err(|_| AppError::Unauthorized("invalid authorization header".into()))?;
    // Bot credentials keep today's answers: 403 for a valid bot token, 401
    // for an unknown one, and nothing is written.
    if let Some(bot_token) = header.strip_prefix("Bot ") {
        return match crate::auth_extractor::bot_auth_user(&state, bot_token).await? {
            Some(_) => Err(AppError::Forbidden(
                "Manage bot credentials through the owner bot settings".into(),
            )),
            None => Err(AppError::Unauthorized("invalid bot token".into())),
        };
    }
    let token = header
        .strip_prefix("Bearer ")
        .ok_or_else(|| AppError::Unauthorized("missing Bearer prefix".into()))?;
    let claims = decode_sign_out_token(token, &state.config.jwt_secret)?;
    let Some(sign_in) = crate::state::RevocationStore::sign_in_of(&claims.jti).map(str::to_owned) else {
        // An older token without a sign-in id: today's rule.
        let auth = crate::auth_extractor::authenticate_access_token(&state, token).await?;
        state.revoke_token_with_exp(auth.jti, auth.exp).await?;
        return Ok(Json(json!({ "success": true })));
    };
    // Written unless this sign-in is already ended, even when the account's
    // floor already refuses this token: a password change keeps the sign-in
    // going with newer tokens.
    state.end_sign_in(sign_in.clone()).await?;
    // A guest has one sign-in, so this was the visit: the place does not wait.
    if claims.is_guest {
        if let Ok(guest) = claims.sub.parse::<i64>() { state.guest_places.visit_ended(guest); }
    }
    // The device's own push unsubscribe is often refused at sign-out (its
    // access token has expired), so the sign-in's push devices go here too.
    if let Err(error) = state.push_store.remove_for_sign_in(&sign_in).await {
        tracing::warn!("logout: could not delete the signed-out sign-in's push devices: {error}");
    }
    Ok(Json(json!({ "success": true })))
}

/// Decode a Bearer token for sign-out: the signature is checked, expiry is
/// not, then only an account access token of a real account that expired at
/// most 31 days ago is accepted.
fn decode_sign_out_token(token: &str, secret: &str) -> Result<crate::auth_extractor::JwtClaims> {
    let refused = || AppError::Unauthorized("Account access token required".into());
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    let claims = jsonwebtoken::decode::<crate::auth_extractor::JwtClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map_err(|_| refused())?
    .claims;
    if !matches!(claims.token_type.as_str(), "" | "access")
        || claims.stepup
        || claims.sub.parse::<i64>().unwrap_or(0) <= 0
        || claims.iat < 0
        || claims.exp < Utc::now().timestamp() - SIGN_OUT_GRACE_SECONDS
    {
        return Err(refused());
    }
    Ok(claims)
}

/// Refresh request
#[derive(Debug, Deserialize)]
struct RefreshRequest {
    #[serde(rename = "refreshToken")]
    refresh_token: String,
}

/// POST /api/auth/refresh — exchange a valid refresh token for a new access+refresh pair.
/// Implements single-use rotating refresh tokens with reuse detection (family revocation).
async fn handle_refresh(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RefreshRequest>,
) -> Result<Json<AuthResponse>> {
    let refresh_token = req.refresh_token.trim();
    if refresh_token.is_empty() {
        return Err(AppError::BadRequest("refreshToken is required".into()));
    }

    // Decode and validate the refresh token
    let claims = decode_token(refresh_token, &state.config.jwt_secret).await?;

    // Must be a refresh token
    if claims.token_type != "refresh" {
        return Err(AppError::Unauthorized(
            "invalid token type for refresh".into(),
        ));
    }

    let user_id = claims
        .sub
        .parse::<i64>()
        .map_err(|_| AppError::Unauthorized("invalid user_id in token".into()))?;

    // Check blacklist (banned users cannot refresh)
    if let Some(blacklist) = state.get_blacklist().await {
        if let Some(entry) = blacklist.is_user_banned(user_id).await {
            return Err(blacklist.refusal(format!("Account banned: {}. Contact server admin.", entry.reason)));
        }
    }

    // Checked before the single-use record: this token is not one of this
    // database's, so its return says nothing about a stolen one.
    if claims.iat >= 0 && state.revocations.read().await
        .from_before_a_restore(user_id, claims.iat, claims.exp, claims.known_lifetime())
    {
        return Err(AppError::Unauthorized("Refresh token is no longer valid. Sign in again.".into()));
    }

    // A refresh stays in the sign-in it came from; an older token without
    // one starts a new sign-in.
    let sign_in = crate::state::RevocationStore::sign_in_of(&claims.jti).map(str::to_owned);
    // Single-use burn and theft response share a durable write boundary.
    let (authenticated_at, attempt) = match state.consume_refresh(user_id, claims.jti.clone(), claims.iat, claims.exp).await {
        Ok(renewed) => renewed,
        Err(refused) => return Err(or_kept_already(&state, claims.is_guest, user_id, refused).await),
    };

    // Load user profile for response
    let user_row = state
        .wdb
        .get_user(user_id as u64)
        .await
        .map_err(|e| AppError::Internal(format!("wdb get_user: {e}")))?
        .ok_or_else(|| AppError::Unauthorized("user not found".into()))?;

    let username = user_row.username.clone();
    let handle = user_row.handle.clone();
    let color = user_row.color.clone();
    let is_guest = user_row.password_hash.is_empty();
    // A guest is not renewed while guest access is closed (question 2). The
    // refresh token above is already spent, so the session ends here.
    if is_guest
        && crate::guest_departure::evaluate_at(&state, crate::guest_departure::now_micros()).await
            == crate::guest_departure::GuestStanding::Closed
    {
        state.renewals.refused(user_id, &claims.jti);
        return Err(AppError::Unauthorized(
            "Guest access is closed on this server".into(),
        ));
    }

    // Mint fresh access + refresh pair
    let (access_token, refresh_token) =
        match generate_account_jwts(&state, user_id, &username, is_guest, Some(authenticated_at), sign_in.as_deref()).await {
            Ok(pair) => pair,
            // Kept since the line above, so this pair would be one of the visit.
            Err(refused) => return Err(or_kept_already(&state, claims.is_guest, user_id, refused).await),
        };
    // In case this answer never arrives (see `lost_renewals`).
    let sent = (
        decode_token(&access_token, &state.config.jwt_secret).await?,
        decode_token(&refresh_token, &state.config.jwt_secret).await?,
    );
    let pair = crate::lost_renewals::Pair { access: (sent.0.jti, sent.0.exp), refresh: (sent.1.jti, sent.1.exp) };
    let revocations = state.revocations.read().await;
    if revocations.sign_in_ended(&claims.jti) {
        return Err(AppError::Unauthorized("This sign-in was ended".into()));
    }
    // The device asked twice at once. The other answer counts, or the next try does.
    if !state.renewals.sent(user_id, &claims.jti, attempt, pair) {
        return Err(AppError::ServiceUnavailable("This sign-in was just renewed by another request. Try again.".into()));
    }
    drop(revocations);

    Ok(Json(AuthResponse::new(
        access_token,
        refresh_token,
        false,
        AuthUserProfile {
            id: user_id,
            username,
            handle,
            color,
            is_registered: !is_guest,
        },
    )
    .for_known_device(&state)))
}

/// Recover ownership using a one-time recovery code. This is the escape
/// hatch when the owner is locked out (e.g. password changed by an attacker):
/// presenting a valid code bound to `userId` reasserts ownership and forces
/// a global token revocation. No JWT required.
///
/// With `newPassword` the account also gets that password, in the same write: a
/// code would otherwise not help the owner it was made for, who cannot sign in.
///
/// Tries are not counted: a code is 122 random bits, so guessing is hopeless at
/// any speed, and nobody's flood can keep the owner from using one. The answer
/// carries a device proof, so signing in next is not held up either.
async fn handle_recover(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<RecoverRequest>,
) -> Result<Json<Value>> {
    // Judged before the code is looked at, so it says nothing about the code, and a
    // code is not used up by a password that cannot be taken.
    if let Some(password) = payload.new_password.as_deref() {
        validate_new_password(password)?;
    }
    let refused = || AppError::Unauthorized("invalid or already-used recovery code".into());
    let Some(blacklist) = state.get_blacklist().await else {
        return Err(AppError::Internal("Ban enforcement unavailable".into()));
    };
    let (code, user_id) = match (payload.user_id, &payload.new_password) {
        // The older form of this request: everything is judged in the owned worker.
        (Some(named), None) => (payload.code, named),
        (named, _) => state
            .recovery_code_account(&payload.code)
            .await
            .filter(|(_, account)| named.is_none_or(|named| named == *account))
            .ok_or_else(refused)?,
    };
    // A former owner's code outlives an operator reset. Whoever was banned since does
    // not take the server back with it. The answer is that of a wrong code.
    if blacklist.is_user_banned(user_id).await.is_some() {
        return Err(refused());
    }
    // Only a right code gets this far, so nobody can make the server hash for nothing,
    // and it waits in the line of signed-in people: a flood at sign-in is not in the way.
    let password_hash = match payload.new_password {
        Some(password) => {
            let lane = state.login_guard.sign_in(user_id, None);
            Some(hash_password(&state, &lane, password).await?)
        }
        None => None,
    };
    let changed = password_hash.is_some();
    if !state.recover_owner_with_code_and_password(&code, user_id, password_hash).await? {
        return Err(refused());
    }
    let account = state.wdb.get_user(user_id as u64).await.ok().flatten();
    if changed {
        if let Some(account) = &account {
            let names: Vec<&str> = std::iter::once(account.username.as_str()).chain(account.handle.as_deref()).collect();
            state.login_guard.clear_account(user_id, &names);
        }
        let changed_at = Utc::now().timestamp_millis();
        if let Err(error) = super::staff_resets::close_notices(&state.config.data_dir, user_id, changed_at).await {
            tracing::error!("Cannot close staff password reset notices: {error}");
        }
    }
    let floor = state.revocations.read().await.account_watermark(user_id).1;
    let issued_at = Utc::now().timestamp().max(i64::try_from(floor).unwrap_or(i64::MAX));
    let device_proof = crate::device_proof::mint(
        &state.config.jwt_secret,
        user_id,
        &uuid::Uuid::new_v4().to_string(),
        issued_at,
    );
    Ok(Json(json!({
        "success": true,
        "owner_user_id": user_id,
        "username": account.map(|account| account.username),
        "passwordChanged": changed,
        "deviceProof": device_proof,
    })))
}

/// Why this server admits no guests right now, or `None` when it does.
///
/// Guests are admitted only when the saved join setting says `allowGuest`
/// true and the mode is neither invite nor closed (owner's answer to
/// question 1). No saved setting, or one without a true `allowGuest`, refuses
/// guests. A damaged or unreadable setting is an error, never an admission.
pub(crate) fn guest_admission_refusal(state: &AppState) -> Result<Option<&'static str>> {
    if state.desktop_bootstrap_token.is_some() {
        return Ok(Some(
            "Guest access is disabled; use an invitation to create an account",
        ));
    }
    if state.seen_files.is_waiting() {
        return Ok(Some(crate::seen_files::NOBODY_JOINS));
    }
    if crate::api::server_center::raid_mode_active(&state.config.data_dir)? {
        return Ok(Some(
            "Guest joins are temporarily paused while raid mode is active",
        ));
    }
    let auth_policy = load_auth_policy(state)?;
    let guests_on = auth_policy.get("allowGuest").and_then(Value::as_bool) == Some(true);
    let invite_or_closed = matches!(
        auth_policy.get("mode").and_then(Value::as_str),
        Some("invite" | "closed")
    );
    if !guests_on || invite_or_closed {
        return Ok(Some("Guest access is disabled on this server"));
    }
    Ok(None)
}

/// Whether a saved join setting takes guests, told from the setting alone: raid
/// mode and the desktop app's own server are left out, because they refuse
/// guests for now without changing what is saved. Agrees with
/// `guest_admission_refusal` in everything else.
pub(crate) fn saved_policy_admits_guests(policy: Option<&Value>) -> bool {
    let Some(policy) = policy.and_then(Value::as_object) else { return false };
    policy.get("allowGuest") == Some(&Value::Bool(true))
        && policy.get("mode").is_none_or(|mode| mode == "open")
        && policy.get("allowRegister").is_none_or(Value::is_boolean)
        && policy.get("emailVerifyRequired") != Some(&Value::Bool(true))
}

/// Guest login (no password required)
async fn handle_guest(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Json(req): Json<GuestRequest>,
) -> Result<Json<AuthResponse>> {
    if state.desktop_bootstrap_token.is_some() {
        return Err(AppError::Forbidden(
            "Guest access is disabled; use an invitation to create an account".into(),
        ));
    }
    // WS-5b: a limit on new guests for each home, seen through the operator's
    // own proxy. Tailcat clients validated through the in-process forwarder
    // token share one count, including reconnects that change the pipe ID.
    let mut guest_limiter = state.guest_rate_limiter.write().await;
    let now = chrono::Utc::now().timestamp();
    guest_limiter.retain(|_, (_, started)| now.saturating_sub(*started) < 3600);
    if guest_limiter.len() >= 10_000 { return Err(AppError::Forbidden("Guest joining is busy; try again later".into())); }
    let home = crate::login_guard::Source::home(&state, &headers, peer);
    let (count, _) = guest_limiter.entry(home).or_insert((0, now));
    *count = count.saturating_add(1);
    // 5 new guests an hour from one home.
    if *count > 5 {
        return Err(AppError::Forbidden(
            "Guest creation rate limit exceeded. Try again later.".into(),
        ));
    }
    drop(guest_limiter);

    if let Some(reason) = guest_admission_refusal(&state)? {
        return Err(AppError::Forbidden(reason.into()));
    }
    // The generated default is server-made; only a chosen name is checked.
    let username = match req.username.as_deref() {
        Some(raw) => crate::api::user::account_username(raw).map_err(AppError::BadRequest)?,
        None => format!("Guest_{}", uuid::Uuid::new_v4()),
    };

    // Guest users: empty password hash, handle = username. Claiming a name
    // waits for GRANTS so it cannot land inside an invited registration's
    // window between its name checks and its account creation.
    let user_id_u64 = {
        let _grants_guard = super::invites::GRANTS.lock().await;
        state.sync_name_rule().await;
        state.wdb.create_user(&username, None, "").await?
    };
    let user_id = user_id_u64 as i64;
    // A later closing of guest access must sign this guest out, and a closing
    // that raced this creation refuses it here (question 2).
    if let Some(reason) = crate::guest_departure::admit_new_guest(&state, user_id).await? {
        return Err(AppError::Forbidden(reason.into()));
    }

    let (access_token, refresh_token) =
        generate_account_jwts(&state, user_id, &username, true, None, None).await?;

    Ok(Json(AuthResponse::new(
        access_token,
        refresh_token,
        false,
        AuthUserProfile {
            id: user_id,
            username: username.clone(),
            handle: Some(username.to_lowercase()),
            color: "#98D8C8".to_string(),
            is_registered: false,
        },
    )))
}

/// The page knows this sentence (`authRefresh.ts`).
const KEPT_ALREADY: &str = "This place is kept already. Sign in with your password";

/// Why a guest's sign-in is not renewed. When another window of theirs kept the
/// place, nothing ended, and the password opens it.
async fn or_kept_already(state: &AppState, guest: bool, user_id: i64, refused: AppError) -> AppError {
    let kept = guest
        && matches!(refused, AppError::Unauthorized(_))
        && matches!(state.wdb.get_user(user_id as u64).await, Ok(Some(row)) if !row.password_hash.is_empty());
    if kept { AppError::Unauthorized(KEPT_ALREADY.into()) } else { refused }
}

#[derive(Debug, Deserialize)]
struct KeepPlaceRequest {
    password: String,
    #[serde(rename = "inviteToken")]
    invite_token: Option<String>,
}

/// POST /api/auth/keep-place: a guest becomes a member. The account stays the
/// same one, with its number, name, messages and rooms; it only gets a password.
/// The join rules are those for a new account at this moment.
async fn handle_keep_place(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    auth: AuthUser,
    Json(req): Json<KeepPlaceRequest>,
) -> Result<Json<AuthResponse>> {
    if auth.is_bot {
        return Err(AppError::Forbidden("Bots have no place to keep".into()));
    }
    let token = req.invite_token.as_deref();
    let invited = came_through_the_invited_door(&state, &headers, &peer, token.is_some())?;
    // The first account of a server is its owner's and is made on the set-up page.
    if state.needs_setup().await {
        return Err(AppError::Forbidden("This server has no owner yet".into()));
    }
    new_members_get_in(&state, token.is_some())?;
    validate_new_password(&req.password)?;
    // Also the answer to somebody whose first try worked and got lost on the way.
    let already = || AppError::Conflict(KEPT_ALREADY.into());
    let proof = state.guest_proof(&auth).await?.ok_or_else(already)?;

    let counted = count_new_member(&state, &headers, peer, token, invited).await?;
    let password_hash = match hash_password(&state, &own_lane(&state, &auth), req.password).await {
        Ok(hash) => hash,
        Err(error) => {
            give_back_the_count(&state, counted).await;
            return Err(error);
        }
    };

    // As in a registration. It also keeps the sweep that ends the visits of
    // guests (`end_guest`) from taking an account that is just being kept.
    let _grants_guard = super::invites::GRANTS.lock().await;
    // The rules may have changed while the password was hashed.
    new_members_get_in(&state, token.is_some())?;
    // Asked before the invitation: another window may have kept the place with the
    // same one, and a visit that ended uses none up.
    if state.guest_proof(&auth).await?.ok_or_else(already)?.watermark != proof.watermark {
        return Err(AppError::Unauthorized("Guest sign-in is no longer valid".into()));
    }
    let (invitation, invited_role) = match token {
        Some(token) => usable_invitation(&state, token).await.map(|(id, role)| (Some(id), role))?,
        None => (None, None),
    };
    redeem(&state, token, invitation.as_deref())?;
    let user_id = auth.user_id;
    let sign_in = crate::state::RevocationStore::sign_in_of(&auth.jti).map(str::to_owned);
    let watermark = state.replace_password(auth, user_id, proof, password_hash, false).await?;
    if let Some(invitation) = &invitation {
        state.invite_door.joined(invitation, user_id);
        state.invite_notes.joined(invitation, user_id);
    }
    if let Err(error) = super::server_center::mark_welcome_pending(&state, user_id).await {
        tracing::warn!(%error, user_id, "new member welcome marker could not be saved");
    }
    drop(_grants_guard);
    give_the_role_of_an_invitation(&state, user_id, invited_role).await;

    let member = state.wdb.get_user(user_id as u64).await?
        .ok_or_else(|| AppError::Unauthorized("user not found".into()))?;
    let (access_token, refresh_token) =
        generate_account_jwts(&state, user_id, &member.username, false, Some(watermark), sign_in.as_deref()).await?;
    Ok(Json(AuthResponse::new(
        access_token,
        refresh_token,
        false,
        AuthUserProfile {
            id: user_id,
            username: member.username,
            handle: member.handle,
            color: member.color,
            is_registered: true,
        },
    )
    .for_known_device(&state)))
}

#[derive(Debug, Deserialize)]
struct ChangePasswordRequest {
    #[serde(rename = "currentPassword")]
    current_password: String,
    #[serde(rename = "newPassword")]
    new_password: String,
}

/// POST /api/auth/change-password — authenticated user changes their own password.
async fn handle_change_password(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest {
        return Err(AppError::Unauthorized("Account password authentication required".into()));
    }
    validate_new_password(&req.new_password)?;

    let proof = state.password_proof(&auth, auth.user_id).await?;
    let mut attempt = admit_own_password(&state, &auth)?;
    if !password_matches(&mut attempt, req.current_password, Some(proof.hash.clone())).await? {
        attempt.wrong();
        return Err(AppError::Unauthorized(
            "Current password is incorrect".into(),
        ));
    }

    attempt.right();

    let password_hash = hash_password(&state, &own_lane(&state, &auth), req.new_password).await?;
    let target = auth.user_id;
    // The new pair continues the sign-in that made the change.
    let sign_in = crate::state::RevocationStore::sign_in_of(&auth.jti).map(str::to_owned);
    let watermark = state.replace_password(auth, target, proof, password_hash, false).await?;
    // The member now holds a password of their own: stop telling them a staff
    // reset happened (question 10). The record itself stays.
    let changed_at = Utc::now().timestamp_millis();
    if let Err(error) =
        super::staff_resets::close_notices(&state.config.data_dir, target, changed_at).await
    {
        tracing::error!("Cannot close staff password reset notices: {error}");
    }

    // Every older token of this account is now cut off, including this
    // device's refresh token. Hand the device a pair made after the cut so it
    // stays signed in. Minting against the watermark captured inside
    // replace_password refuses if another reset or sign-out landed since;
    // the password is changed either way and the person signs in again.
    let username = state
        .wdb
        .get_user(target as u64)
        .await
        .map_err(|e| AppError::Internal(format!("wdb get_user: {e}")))?
        .ok_or_else(|| AppError::Unauthorized("user not found".into()))?
        .username;
    let (access_token, refresh_token) = generate_account_jwts(
        &state,
        target,
        &username,
        false,
        Some(watermark),
        sign_in.as_deref(),
    )
    .await?;

    let device_proof = crate::device_proof::for_session(&state.config.jwt_secret, &access_token);
    Ok(Json(json!({
        "success": true,
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "deviceProof": device_proof,
    })))
}

/// JWT claims structure
#[derive(Debug, Serialize, Deserialize)]
struct JwtClaims {
    sub: String, // User ID
    username: String,
    is_guest: bool,
    exp: i64,     // Expiration timestamp
    iat: i64,     // Issued at timestamp
    jti: String,  // Unique token ID, for revocation
    stepup: bool, // True only for step-up tokens (re-verified password)
    #[serde(default)]
    token_type: String, // "access" or "refresh"; missing = legacy access token
}

/// Mint a coherent account pair under one revocation snapshot. A successful
/// fresh proof after a reset must work immediately, even when the cutoff is
/// the next Unix second. Only iat is clamped; wall-clock TTLs are unchanged.
async fn generate_account_jwts(
    state: &AppState,
    user_id: i64,
    username: &str,
    is_guest: bool,
    authenticated_at: Option<(u64, u64)>,
    sign_in: Option<&str>,
) -> Result<(String, String)> {
    let now = Utc::now();
    // Every token of one sign-in carries its id as `<sign-in>.<token>`; a
    // refresh passes the id on, a new sign-in starts one.
    let sign_in = sign_in.map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);
    let revocations = state.revocations.read().await;
    crate::auth_extractor::ensure_human_principal(state, user_id).await?;
    let issued_at =
        authenticated_issue_time(&revocations, user_id, authenticated_at, now.timestamp())?;
    let mint = |kind: &str, ttl: Duration| -> Result<String> {
        Ok(encode(
            &Header::default(),
            &JwtClaims {
                sub: user_id.to_string(),
                username: username.to_string(),
                is_guest,
                exp: (now + ttl).timestamp(),
                iat: issued_at,
                jti: format!("{sign_in}.{}", uuid::Uuid::new_v4()),
                stepup: false,
                token_type: kind.into(),
            },
            &EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        )?)
    };
    let access = mint("access", Duration::seconds(crate::auth_extractor::ACCESS_TTL_SECONDS))?;
    let refresh = mint(
        "refresh",
        if is_guest {
            Duration::seconds(crate::auth_extractor::GUEST_REFRESH_TTL_SECONDS)
        } else {
            Duration::seconds(crate::auth_extractor::REFRESH_TTL_SECONDS)
        },
    )?;
    Ok((access, refresh))
}

/// A password proof belongs to the revocation cut captured with its account
/// row. A changed cut requires a fresh proof; a current proof can use the
/// cutoff immediately without lengthening its wall-clock expiration.
fn authenticated_issue_time(
    revocations: &crate::state::RevocationStore,
    user_id: i64,
    authenticated_at: Option<(u64, u64)>,
    now: i64,
) -> Result<i64> {
    let watermark = revocations.account_watermark(user_id);
    if authenticated_at.is_some_and(|proof| proof != watermark) {
        return Err(AppError::Unauthorized(
            "Account sessions changed during authentication. Sign in again.".into(),
        ));
    }
    i64::try_from((now.max(0) as u64).max(watermark.0).max(watermark.1))
        .map_err(|_| AppError::Internal("Invalid account revocation timestamp".into()))
}

/// Generate a short-lived step-up JWT after the user re-proves their password.
/// This token (carried in `X-Stepup-Token`) is required for destructive admin
/// operations, so a stolen long-lived bearer token is not sufficient on its own.
async fn generate_stepup_jwt(
    state: &AppState,
    user_id: i64,
    username: &str,
    authenticated_at: (u64, u64),
) -> Result<String> {
    use crate::auth_extractor::STEPUP_TTL_SECONDS;
    let now = Utc::now();
    let expiration = now + Duration::seconds(STEPUP_TTL_SECONDS);
    let revocations = state.revocations.read().await;
    crate::auth_extractor::ensure_human_principal(state, user_id).await?;
    let issued_at = authenticated_issue_time(
        &revocations,
        user_id,
        Some(authenticated_at),
        now.timestamp(),
    )?;

    let claims = JwtClaims {
        sub: user_id.to_string(),
        username: username.to_string(),
        is_guest: false,
        exp: expiration.timestamp(),
        iat: issued_at,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: true,
        token_type: "access".to_string(),
    };

    let token = encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )?;

    Ok(token)
}

/// Step-up request — re-present the account password to mint a short-lived
/// step-up token used for destructive admin actions.
#[derive(Debug, Deserialize)]
struct StepUpRequest {
    password: String,
}

/// POST /api/auth/stepup — prove the current password and receive a step-up token.
async fn handle_stepup(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<StepUpRequest>,
) -> Result<Json<Value>> {
    use crate::auth_extractor::STEPUP_TTL_SECONDS;

    let (user_row, authenticated_at) = {
        // Match login's password-row snapshot: a reset during verification
        // cannot turn an old password proof into a fresh step-up credential.
        let revocations = state.revocations.read().await;
        let user = state
            .wdb
            .get_user(auth.user_id as u64)
            .await
            .map_err(|e| AppError::Internal(format!("wdb get_user: {e}")))?
            .ok_or_else(|| AppError::Unauthorized("user not found".into()))?;
        (user, revocations.account_watermark(auth.user_id))
    };

    // Guests cannot perform step-up; they have no password. The sign-in of a visit stays
    // a guest's until it runs out, also once the place was kept.
    if auth.is_guest || user_row.password_hash.is_empty() {
        return Err(AppError::Unauthorized(
            "this account has no password; step-up unavailable".into(),
        ));
    }

    let mut attempt = admit_own_password(&state, &auth)?;
    if !password_matches(&mut attempt, req.password, Some(user_row.password_hash)).await? {
        attempt.wrong();
        return Err(AppError::Unauthorized("invalid password".into()));
    }

    attempt.right();

    let token = generate_stepup_jwt(&state, auth.user_id, &auth.username, authenticated_at).await?;
    Ok(Json(json!({
        "stepupToken": token,
        "expiresInSeconds": STEPUP_TTL_SECONDS,
    })))
}

/// How long a call relay (TURN) password opens new relay connections. It
/// cannot be taken back, so it also bounds how long somebody who was banned
/// keeps it. A connection that is open when it runs out goes on: coturn checks
/// the time only when a connection is opened
/// (scripts/turn-credential-lifetime-proof.mjs shows it on a real one).
pub const TURN_CREDENTIAL_TTL_SECONDS: u64 = 2 * 60 * 60;

/// TURN credentials — GET /api/media/turn-credentials
/// Bearer token required. Optional `relayId` query param.
#[derive(Debug, Deserialize)]
pub struct TurnCredentialsQuery {
    #[serde(rename = "relayId")]
    relay_id: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct TurnCredentialsResponse {
    turn: TurnCredentialsPayload,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCredentialsPayload {
    server: String,
    port: u16,
    use_turns: bool,
    username: String,
    credential: String,
    /// By this server's clock. Apps from before `expires_in_seconds` compare
    /// it with their own.
    expires_at: u64,
    /// The same as a number of seconds, so that an app on a computer with a
    /// wrong clock keeps the password exactly as long as it is good.
    expires_in_seconds: u64,
    relay_id: Option<i64>,
    source: String,
}

/// Generate TURN credentials for WebRTC (GET, Bearer-authenticated)
pub async fn handle_turn_credentials(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    axum::extract::Query(query): axum::extract::Query<TurnCredentialsQuery>,
) -> Result<Json<TurnCredentialsResponse>> {
    // Owner decision (question 22): bot accounts never receive a call relay
    // password, on any of the three routes that share this handler. The
    // registry check is defence in depth; a bearer token for a bot id is
    // already refused by the extractor.
    if auth.is_bot || state.is_bot_user(auth.user_id as u64).await {
        return Err(AppError::Forbidden(
            "Bot accounts do not receive call relay credentials".into(),
        ));
    }
    let user_id = auth.user_id;

    if !state.config.turn_enabled {
        return Err(AppError::BadRequest("TURN server not enabled".into()));
    }

    let endpoint = state
        .config
        .turn_endpoint()
        .map_err(|error| AppError::BadRequest(error.into()))?
        .ok_or_else(|| AppError::BadRequest("TURN server not enabled".into()))?;

    let turn_secret = state
        .config
        .turn_secret
        .as_ref()
        .ok_or_else(|| AppError::BadRequest("TURN secret not configured".into()))?;

    let expiry = Utc::now().timestamp() as u64 + TURN_CREDENTIAL_TTL_SECONDS;
    let username = format!("{}:{}", expiry, user_id);
    let credential = generate_turn_password(&username, turn_secret, expiry);

    Ok(Json(TurnCredentialsResponse {
        turn: TurnCredentialsPayload {
            server: endpoint.server,
            port: endpoint.port,
            use_turns: endpoint.use_turns,
            username,
            credential,
            expires_at: expiry,
            expires_in_seconds: TURN_CREDENTIAL_TTL_SECONDS,
            relay_id: query.relay_id,
            source: "origin".to_string(),
        },
    }))
}

/// Generate TURN password using HMAC
fn generate_turn_password(username: &str, secret: &str, _expiry: u64) -> String {
    use hmac::{Hmac, Mac};
    use sha1::Sha1;
    use sha2::digest::KeyInit;

    type HmacSha1 = Hmac<Sha1>;

    let mut mac =
        HmacSha1::new_from_slice(secret.as_bytes()).expect("HMAC can take key of any size");
    mac.update(username.as_bytes());

    let result = mac.finalize();
    let code_bytes = result.into_bytes();

    // Base64 encode
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    BASE64.encode(code_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use std::sync::Arc;
    use tempfile::tempdir;

    fn caller() -> Caller {
        Caller { headers: Default::default(), peer: ([192, 0, 2, 1], 4000).into() }
    }

    async fn make_test_state() -> (tempfile::TempDir, Arc<AppState>) {
        // Keep the TempDir alive for the whole test: dropping it deletes the
        // data dir out from under AppState and the first engine write panics
        // with NotFound. Callers must bind the returned TempDir.
        let data_dir = tempdir().unwrap();
        let uploads_dir = data_dir.path().join("uploads");
        std::fs::create_dir_all(&uploads_dir).unwrap();
        let config = crate::config::ServerConfig {
            host: "127.0.0.1".into(),
            port: 3001,
            data_dir: data_dir.path().to_string_lossy().to_string(),
            uploads_dir: uploads_dir.to_string_lossy().to_string(),
            jwt_secret: "test-secret".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test-node".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: data_dir
                .path()
                .join("blacklist.txt")
                .to_string_lossy()
                .to_string(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: Default::default(),
        };
        (data_dir, Arc::new(AppState::new(config).await.unwrap()))
    }

    #[tokio::test]
    async fn bot_logout_is_account_only_and_does_not_write_jwt_denials() {
        use tower::ServiceExt;
        let (_directory, state) = make_test_state().await;
        let bot = state.wdb.create_user("logout-service-account", None, "").await.unwrap();
        let (opaque, record) = state.bot_registry.create(bot).await.unwrap();
        let app = routes(state.clone()).with_state(state.clone());
        let response = app.oneshot(axum::http::Request::post("/logout")
            .header(axum::http::header::AUTHORIZATION, format!("Bot {opaque}"))
            .body(axum::body::Body::empty()).unwrap()).await.unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        assert_eq!(state.bot_registry.authenticate(&opaque).await, Some(bot));
        assert!(!state.revocations.read().await.jtis.contains_key(&record.token_hash));
    }

    #[tokio::test]
    async fn overlong_password_change_and_registration_are_rejected_without_changing_legacy_credentials() {
        let (_directory, state) = make_test_state().await;
        let legacy_password = format!("{}OLD", "x".repeat(72));
        let legacy_hash = bcrypt::hash(&legacy_password, 4).unwrap();
        let uid = state.wdb.create_user("long-password-owner", None, &legacy_hash).await.unwrap() as i64;
        state.claim_ownership(uid, "long-password-owner").await.unwrap();
        let response = handle_login(State(state.clone()), caller(), Json(LoginRequest {
            username: "long-password-owner".into(), password: legacy_password.clone(),
        })).await.expect("existing overlong bcrypt credentials remain usable");
        let auth = AuthUser::from_claims(decode_token(&response.0.access_token, &state.config.jwt_secret).await.unwrap()).unwrap();
        let cutoff = state.revocations.read().await.account_watermark(uid);
        for new_password in [format!("{}NEW", "x".repeat(72)), "💬".repeat(19)] {
            assert!(matches!(handle_change_password(State(state.clone()), auth.clone(), Json(ChangePasswordRequest {
                current_password: legacy_password.clone(), new_password: new_password.clone(),
            })).await, Err(AppError::BadRequest(_))));
            assert!(matches!(handle_register(State(state.clone()), Default::default(),
                ConnectInfo("127.0.0.1:12345".parse().unwrap()), Json(RegisterRequest {
                    username: "never-created".into(), email: None, password: new_password,
                    handle: None, invite_token: None, community_name: None, starter_channels: None, default_retention: None, who_can_join: None,
                })).await, Err(AppError::BadRequest(_))));
        }
        assert_eq!(state.wdb.get_user(uid as u64).await.unwrap().unwrap().password_hash, legacy_hash);
        assert_eq!(state.revocations.read().await.account_watermark(uid), cutoff);
        assert!(state.wdb.get_user_by_username("never-created").await.unwrap().is_none());
        assert!(crate::auth_extractor::authenticate_access_token(&state, &response.0.access_token).await.is_ok());
        assert!(validate_new_password(&"x".repeat(72)).is_ok());
    }

    #[tokio::test]
    async fn own_password_change_returns_a_pair_that_survives_the_cut_off() {
        use crate::state::RevocationStore;
        let (_directory, state) = make_test_state().await;
        let hash = bcrypt::hash("keepdevice-old-password", 4).unwrap();
        let uid = state.wdb.create_user("keepdevice", None, &hash).await.unwrap() as i64;
        let login = |password: &'static str| {
            let state = state.clone();
            async move {
                handle_login(State(state), caller(), Json(LoginRequest {
                    username: "keepdevice".into(), password: password.into(),
                })).await
            }
        };
        let first = login("keepdevice-old-password").await.expect("login");
        let other = login("keepdevice-old-password").await.expect("second device");
        let claims = decode_token(&first.0.access_token, &state.config.jwt_secret).await.unwrap();
        let sign_in = RevocationStore::sign_in_of(&claims.jti).map(str::to_owned);
        let auth = AuthUser::from_claims(claims).unwrap();
        let body = handle_change_password(State(state.clone()), auth, Json(ChangePasswordRequest {
            current_password: "keepdevice-old-password".into(),
            new_password: "keepdevice-new-password".into(),
        })).await.expect("change password").0;
        assert_eq!(body["success"], true);
        let access = body["accessToken"].as_str().expect("new access token in the answer").to_owned();
        let refresh = body["refreshToken"].as_str().expect("new refresh token in the answer").to_owned();
        // The new pair continues the sign-in that made the change.
        for token in [&access, &refresh] {
            let claims = decode_token(token, &state.config.jwt_secret).await.unwrap();
            assert_eq!(RevocationStore::sign_in_of(&claims.jti).map(str::to_owned), sign_in);
        }
        assert!(crate::auth_extractor::authenticate_access_token(&state, &access).await.is_ok());
        // Every older device, and this device's old refresh token, is cut off.
        for old in [first.0.refresh_token.clone(), other.0.refresh_token.clone()] {
            assert!(matches!(
                handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: old })).await,
                Err(AppError::Unauthorized(_))
            ));
        }
        assert!(crate::auth_extractor::authenticate_access_token(&state, &other.0.access_token).await.is_err());
        // The refused old tokens did not end the new pair.
        let new_claims = decode_token(&access, &state.config.jwt_secret).await.unwrap();
        assert!(!state.is_token_revoked(&new_claims.jti, uid, new_claims.iat).await);
        let renewed = handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh }))
            .await.expect("the new refresh token works");
        assert!(handle_refresh(State(state.clone()), Json(RefreshRequest {
            refresh_token: renewed.0.refresh_token.clone(),
        })).await.is_ok(), "the rotated new refresh token works");
        assert!(login("keepdevice-new-password").await.is_ok());
    }

    #[tokio::test]
    async fn an_invitation_is_not_spent_on_a_name_taken_while_it_waited() {
        use tower::ServiceExt;
        let (_directory, state) = make_test_state().await;
        let owner = state.wdb.create_user("invite-race-owner", None, "owner-hash").await.unwrap() as i64;
        state.claim_ownership(owner, "invite-race-owner").await.unwrap();
        let (owner_token, _) = generate_account_jwts(&state, owner, "invite-race-owner", false, None, None).await.unwrap();
        let created = crate::api::invites::routes(state.clone()).with_state(state.clone())
            .oneshot(axum::http::Request::post("/")
                .header(axum::http::header::AUTHORIZATION, format!("Bearer {owner_token}"))
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(r#"{"expiresInHours":24}"#)).unwrap())
            .await.unwrap();
        assert_eq!(created.status(), axum::http::StatusCode::OK);
        let body: Value = serde_json::from_slice(&axum::body::to_bytes(created.into_body(), usize::MAX).await.unwrap()).unwrap();
        let token = body["token"].as_str().unwrap().to_string();
        // Long enough for the registration to hash its password and reach the
        // invitation step while 'racer2' does not exist yet.
        let started = std::time::Instant::now();
        bcrypt::hash("racer-password-1", bcrypt::DEFAULT_COST).unwrap();
        let wait = (started.elapsed() * 3).max(std::time::Duration::from_secs(2));

        let grants = crate::api::invites::GRANTS.lock().await;
        let racer = tokio::spawn({
            let state = state.clone();
            let token = token.clone();
            async move {
                handle_register(State(state), Default::default(),
                    ConnectInfo("127.0.0.1:12345".parse().unwrap()), Json(RegisterRequest {
                        username: "racer2".into(), email: None, password: "racer-password-1".into(),
                        handle: None, invite_token: Some(token), community_name: None, starter_channels: None, default_retention: None, who_can_join: None,
                    })).await
            }
        });
        tokio::time::sleep(wait).await;
        let direct = state.wdb.create_user("racer2", None, "direct-hash").await.unwrap();
        drop(grants);
        let result = racer.await.unwrap();
        assert!(
            matches!(&result, Err(AppError::BadRequest(message)) if message == "Username already taken"),
            "registration racing a taken name must be refused as taken: {:?}", result.as_ref().map(|_| ()),
        );
        let account = state.wdb.get_user_by_username("racer2").await.unwrap().unwrap();
        assert_eq!((account.user_id, account.password_hash.as_str()), (direct, "direct-hash"));
        assert!(
            crate::api::invites::consume(&state.config.data_dir, &token).is_ok(),
            "the refused registration spent the invitation",
        );
    }

    /// Who may turn guests on is decided on the saved setting alone; it has to
    /// read every setting the way the guest route does.
    #[tokio::test]
    async fn the_saved_setting_reads_as_the_guest_route_reads_it() {
        let (_directory, state) = make_test_state().await;
        let file = std::path::Path::new(&state.config.data_dir).join("admin_policies.json");
        let mut taken = 0;
        let absent = Value::Null;
        for mode in [&absent, &json!("open"), &json!("invite"), &json!("closed"), &json!("verified"), &json!(5)] {
            for guests in [&absent, &json!(true), &json!(false), &json!("yes")] {
                for register in [&absent, &json!(true), &json!(false), &json!("no")] {
                    for email in [&absent, &json!(true), &json!(false), &json!("no")] {
                        let mut policy = json!({});
                        for (field, value) in [("mode", mode), ("allowGuest", guests), ("allowRegister", register), ("emailVerifyRequired", email)] {
                            if !value.is_null() { policy[field] = value.clone(); }
                        }
                        std::fs::write(&file, json!({ "auth_policy": policy }).to_string()).unwrap();
                        let admits = matches!(guest_admission_refusal(&state), Ok(None));
                        assert_eq!(saved_policy_admits_guests(Some(&policy)), admits, "{policy}");
                        taken += usize::from(admits);
                    }
                }
            }
        }
        assert_eq!(taken, 18, "2 modes, 3 ways for accounts, 3 for the e-mail check");
        for nothing in [None, Some(json!(null)), Some(json!([])), Some(json!(true))] {
            assert!(!saved_policy_admits_guests(nothing.as_ref()));
        }
    }

    #[tokio::test]
    async fn guest_joins_and_bot_creation_wait_for_an_invited_registration_to_claim_its_name() {
        use tower::ServiceExt;
        let (_directory, state) = make_test_state().await;
        // Guest access is off until the owner turns it on (question 1), so
        // save an open policy that allows guests before racing a guest join.
        std::fs::write(
            std::path::Path::new(&state.config.data_dir).join("admin_policies.json"),
            br#"{"auth_policy":{"mode":"open","allowGuest":true,"allowRegister":true,"emailVerifyRequired":false}}"#,
        ).unwrap();
        let owner = state.wdb.create_user("guest-race-owner", None, "owner-hash").await.unwrap() as i64;
        state.claim_ownership(owner, "guest-race-owner").await.unwrap();
        let (owner_token, _) = generate_account_jwts(&state, owner, "guest-race-owner", false, None, None).await.unwrap();
        // Creating a bot needs the owner's recent password step-up (question 11).
        let watermark = state.revocations.read().await.account_watermark(owner);
        let owner_stepup = generate_stepup_jwt(&state, owner, "guest-race-owner", watermark).await.unwrap();
        // An invited registration holds GRANTS from its name checks through
        // create_user; while it does, no other path may claim a name.
        let grants = crate::api::invites::GRANTS.lock().await;
        let guest = tokio::spawn({
            let state = state.clone();
            async move {
                handle_guest(State(state), Default::default(),
                    ConnectInfo("127.0.0.2:12345".parse().unwrap()),
                    Json(GuestRequest { username: Some("racer3".into()) })).await
            }
        });
        let bot = tokio::spawn({
            let state = state.clone();
            async move {
                crate::api::bots::routes(state.clone()).with_state(state)
                    .oneshot(axum::http::Request::post("/create")
                        .header(axum::http::header::AUTHORIZATION, format!("Bearer {owner_token}"))
                        .header(crate::auth_extractor::STEPUP_HEADER, owner_stepup)
                        .header(axum::http::header::CONTENT_TYPE, "application/json")
                        .body(axum::body::Body::from(r#"{"username":"racer4"}"#)).unwrap())
                    .await.unwrap()
            }
        });
        let started = std::time::Instant::now();
        bcrypt::hash("bot-timing", bcrypt::DEFAULT_COST).unwrap();
        tokio::time::sleep((started.elapsed() * 3).max(std::time::Duration::from_secs(2))).await;
        assert!(state.wdb.get_user_by_username("racer3").await.unwrap().is_none(),
            "a guest join claimed a name while an invited registration held GRANTS");
        assert!(state.wdb.get_user_by_username("racer4").await.unwrap().is_none(),
            "bot creation claimed a name while an invited registration held GRANTS");
        drop(grants);
        assert!(guest.await.unwrap().is_ok());
        assert_eq!(bot.await.unwrap().status(), axum::http::StatusCode::OK);
        assert!(state.wdb.get_user_by_username("racer3").await.unwrap().is_some());
        assert!(state.wdb.get_user_by_username("racer4").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn one_sign_in_shares_an_id_across_its_tokens_and_refreshes() {
        use crate::state::RevocationStore;
        let (_directory, state) = make_test_state().await;
        let hash = bcrypt::hash("sign-in-id-password", 4).unwrap();
        let uid = state.wdb.create_user("sign-in-id-user", None, &hash).await.unwrap() as i64;
        let mut sign_ins = Vec::new();
        let mut first_refresh = None;
        for _ in 0..2 {
            let response = handle_login(State(state.clone()), caller(), Json(LoginRequest {
                username: "sign-in-id-user".into(), password: "sign-in-id-password".into(),
            })).await.expect("login");
            let access = decode_token(&response.0.access_token, &state.config.jwt_secret).await.unwrap();
            let refresh = decode_token(&response.0.refresh_token, &state.config.jwt_secret).await.unwrap();
            let sign_in = RevocationStore::sign_in_of(&access.jti).map(str::to_owned);
            assert!(sign_in.is_some(), "access token carries a sign-in id: {}", access.jti);
            assert_ne!(access.jti, refresh.jti);
            assert_eq!(sign_in.as_deref(), RevocationStore::sign_in_of(&refresh.jti));
            if first_refresh.is_none() {
                first_refresh = Some(response.0.refresh_token.clone());
            }
            sign_ins.push(sign_in.unwrap());
        }
        assert_ne!(sign_ins[0], sign_ins[1], "each login is its own sign-in");
        let renewed = handle_refresh(State(state.clone()), Json(RefreshRequest {
            refresh_token: first_refresh.unwrap(),
        })).await.expect("refresh");
        for token in [&renewed.0.access_token, &renewed.0.refresh_token] {
            let claims = decode_token(token, &state.config.jwt_secret).await.unwrap();
            assert_eq!(RevocationStore::sign_in_of(&claims.jti), Some(sign_ins[0].as_str()));
        }
    }

    #[tokio::test]
    async fn registered_bot_cannot_login_or_refresh_as_a_human() {
        let (_directory, state) = make_test_state().await;
        let password = "historical-bot-reset-password";
        let hash = bcrypt::hash(password, 4).unwrap();
        let uid = state.wdb.create_user("registered-service-bot", None, &hash).await.unwrap() as i64;
        let (_, refresh) = generate_account_jwts(&state, uid, "registered-service-bot", false, None, None).await.unwrap();
        state.bot_registry.create(uid as u64).await.unwrap();
        assert!(matches!(handle_login(State(state.clone()), caller(), Json(LoginRequest {
            username: "registered-service-bot".into(), password: password.into(),
        })).await, Err(AppError::Unauthorized(_))));
        assert!(matches!(handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh })).await,
            Err(AppError::Unauthorized(_))));
        assert!(generate_account_jwts(&state, uid, "registered-service-bot", false, None, None).await.is_err());
    }

    #[tokio::test]
    async fn of_two_renewals_at_once_one_pair_works_and_its_use_ends_the_second_chance() {
        let (_directory, state) = make_test_state().await;
        let uid = state.wdb.create_user("refresh-race", None, "fixture-password-hash").await.unwrap() as i64;
        let (_, token) = generate_account_jwts(&state, uid, "refresh-race", false, None, None).await.unwrap();
        let claims = decode_token(&token, &state.config.jwt_secret).await.unwrap();
        // Both handlers can perform their preliminary reads, but neither can
        // publish a burn while this guard is held. Wait for both owned writes.
        let reader = state.revocations.read().await;
        let references = Arc::strong_count(&state.revocations);
        let mut tasks = Vec::new();
        for _ in 0..2 {
            let state = state.clone();
            let token = token.clone();
            tasks.push(tokio::spawn(async move {
                handle_refresh(State(state), Json(RefreshRequest { refresh_token: token })).await
            }));
        }
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while Arc::strong_count(&state.revocations) < references + 2 {
                tokio::task::yield_now().await;
            }
        }).await.expect("both refresh writes must reach the serialization boundary");
        drop(reader);
        let mut successes = Vec::new();
        for task in tasks {
            match task.await.unwrap() {
                Ok(response) => successes.push(response.0.access_token),
                // The other one was faster: nobody is signed out for that.
                Err(AppError::ServiceUnavailable(_)) => {}
                Err(error) => panic!("unexpected refresh error: {error}"),
            }
        }
        // Whichever came second revoked what the first one sent (`lost_renewals`).
        let mut working = Vec::new();
        for access in &successes {
            if crate::auth_extractor::authenticate_access_token(&state, access).await.is_ok() {
                working.push(access);
            }
        }
        assert_eq!(working.len(), 1, "of {} answers exactly one pair works", successes.len());
        // Now it was used, so the spent token is a copy. Reuse ends the sign-in it
        // belongs to (owner, 11 December), durably, instead of the whole account.
        assert!(matches!(handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: token })).await,
            Err(AppError::Unauthorized(_))));
        let sign_in = crate::state::RevocationStore::sign_in_of(&claims.jti).expect("a new sign-in carries its id");
        assert!(state.revocations.read().await.jtis.contains_key(
            &crate::state::RevocationStore::sign_in_revocation_key(sign_in)),
            "reuse must durably end the copied token's sign-in");
        for access in successes {
            assert!(crate::auth_extractor::authenticate_access_token(&state, &access).await.is_err(),
                "a token minted before detected theft must be denied");
        }
    }

    #[tokio::test]
    async fn fresh_account_pair_respects_cutoff_without_reviving_an_older_proof() {
        let (_directory, state) = make_test_state().await;
        let uid = state
            .wdb
            .create_user("mint-test", None, "test-hash")
            .await
            .unwrap() as i64;
        let now = Utc::now().timestamp();
        let old_proof = state.revocations.read().await.account_watermark(uid);
        {
            let mut revocations = state.revocations.write().await;
            revocations.epoch = (now + 60) as u64;
            revocations.user_iat_revoked.insert(uid, (now + 120) as u64);
        }
        assert!(matches!(
            generate_account_jwts(&state, uid, "mint-test", false, Some(old_proof), None).await,
            Err(AppError::Unauthorized(_))
        ));
        let current_proof = state.revocations.read().await.account_watermark(uid);
        let (access, refresh) =
            generate_account_jwts(&state, uid, "mint-test", false, Some(current_proof), None)
                .await
                .unwrap();
        let access_claims = decode_token(&access, &state.config.jwt_secret)
            .await
            .unwrap();
        let refresh_claims = decode_token(&refresh, &state.config.jwt_secret)
            .await
            .unwrap();
        assert_eq!(access_claims.iat, now + 120);
        assert_eq!(refresh_claims.iat, access_claims.iat);
        assert!(
            access_claims.exp <= Utc::now().timestamp() + 15 * 60,
            "a future cutoff must not extend token TTL"
        );
        assert!(
            crate::auth_extractor::authenticate_access_token(&state, &access)
                .await
                .is_ok()
        );
        assert!(
            !state
                .is_token_revoked(&refresh_claims.jti, uid, refresh_claims.iat)
                .await
        );
        state.revoke_user(uid).await.unwrap();
        assert!(
            state
                .is_token_revoked(&access_claims.jti, uid, access_claims.iat)
                .await,
            "a repeated cutoff must move beyond freshly clamped tokens"
        );
        let proof = state.revocations.read().await.account_watermark(uid);
        let (access, _) = generate_account_jwts(&state, uid, "mint-test", false, Some(proof), None)
            .await
            .unwrap();
        assert!(
            crate::auth_extractor::authenticate_access_token(&state, &access)
                .await
                .is_ok()
        );
        state.revoke_all_tokens().await.unwrap();
        assert!(
            crate::auth_extractor::authenticate_access_token(&state, &access)
                .await
                .is_err(),
            "global revoke must include tokens minted at a user's future cutoff"
        );
    }

    #[tokio::test]
    async fn stepup_mint_rejects_password_proofs_before_user_or_global_revocation() {
        for scope in ["user", "global"] {
            let (_directory, state) = make_test_state().await;
            let uid = state
                .wdb
                .create_user("stepup-stale-proof", None, "old-password-proof")
                .await
                .unwrap() as i64;
            let proof = state.revocations.read().await.account_watermark(uid);
            match scope {
                "user" => state.revoke_user(uid).await.unwrap(),
                "global" => state.revoke_all_tokens().await.unwrap(),
                _ => unreachable!(),
            }
            assert!(
                matches!(
                    generate_stepup_jwt(&state, uid, "stepup-stale-proof", proof).await,
                    Err(AppError::Unauthorized(_))
                ),
                "a {scope} cutoff must invalidate an earlier password proof"
            );
        }
    }

    #[tokio::test]
    async fn fresh_stepup_proof_uses_future_cutoff_without_extending_ttl_and_remains_revocable() {
        use crate::auth_extractor::{verify_stepup_token, STEPUP_TTL_SECONDS};
        let (_directory, state) = make_test_state().await;
        let uid = state
            .wdb
            .create_user("stepup-fresh-proof", None, "current-password-proof")
            .await
            .unwrap() as i64;
        let now = Utc::now().timestamp();
        {
            let mut revocations = state.revocations.write().await;
            revocations.epoch = (now + 60) as u64;
            revocations.user_iat_revoked.insert(uid, (now + 120) as u64);
        }
        let proof = state.revocations.read().await.account_watermark(uid);
        let token = generate_stepup_jwt(&state, uid, "stepup-fresh-proof", proof)
            .await
            .unwrap();
        let claims = decode_token(&token, &state.config.jwt_secret)
            .await
            .unwrap();
        assert_eq!(claims.iat, now + 120);
        assert!(claims.stepup);
        assert_eq!(claims.token_type, "access");
        assert!(
            claims.exp <= Utc::now().timestamp() + STEPUP_TTL_SECONDS,
            "a future cutoff must not extend the step-up lifetime"
        );
        assert!(verify_stepup_token(&state, &token, uid).await.is_ok());
        state.revoke_user(uid).await.unwrap();
        assert!(verify_stepup_token(&state, &token, uid).await.is_err());

        let proof = state.revocations.read().await.account_watermark(uid);
        let token = generate_stepup_jwt(&state, uid, "stepup-fresh-proof", proof)
            .await
            .unwrap();
        assert!(verify_stepup_token(&state, &token, uid).await.is_ok());
        state.revoke_all_tokens().await.unwrap();
        assert!(verify_stepup_token(&state, &token, uid).await.is_err());
    }

    #[tokio::test]
    async fn refresh_reuse_detects_theft_and_revokes_family() {
        let (_dir, state) = make_test_state().await;

        // Register user
        let register_req = RegisterRequest {
            username: "theftuser".into(),
            email: None,
            password: "password123".into(),
            handle: Some("theftuser".into()),
            invite_token: None,
            community_name: None,
            starter_channels: None, default_retention: None, who_can_join: None,
        };
        let resp = handle_register(
            State(state.clone()),
            axum::http::HeaderMap::new(),
            ConnectInfo("127.0.0.1:12345".parse().unwrap()),
            Json(register_req),
        )
        .await
        .unwrap();
        let refresh_token = resp.0.refresh_token.clone();
        let old_access_token = resp.0.access_token.clone();

        // First refresh - should succeed
        let refresh_req = RefreshRequest {
            refresh_token: refresh_token.clone(),
        };
        let renewed = handle_refresh(State(state.clone()), Json(refresh_req))
            .await
            .unwrap();
        // Its answer arrived: somebody uses it. (One that got lost is the other case: `lost_renewals`.)
        crate::auth_extractor::authenticate_access_token(&state, &renewed.0.access_token).await.unwrap();

        // Second reuse of SAME refresh token - should fail with family revocation
        let refresh_req = RefreshRequest { refresh_token };
        let err = handle_refresh(State(state.clone()), Json(refresh_req))
            .await
            .unwrap_err();
        match err {
            AppError::Unauthorized(msg) => assert!(msg.contains("reuse detected")),
            _ => panic!("expected Unauthorized error"),
        }

        // The stolen-token tripwire: the OLD access token (pre-revocation iat)
        // must now be rejected by the per-request revocation check, while a
        // fresh login mints valid tokens again (floor semantics, not a
        // permanent ban — permanent bans are the 2026-07-23 login-bounce bug).
        let old_claims = decode_token(&old_access_token, &state.config.jwt_secret)
            .await
            .unwrap();
        assert!(
            state
                .is_token_revoked(&old_claims.jti, old_claims.sub.parse().unwrap(), old_claims.iat)
                .await,
            "pre-theft access token must be revoked after family kill"
        );
        let relogin = LoginRequest {
            username: "theftuser".into(),
            password: "password123".into(),
        };
        let resp = handle_login(State(state), caller(), Json(relogin))
            .await
            .expect("login after family revocation must succeed (floor, not ban)");
        assert!(!resp.0.access_token.is_empty());
    }

    async fn register_for_refresh(state: &Arc<AppState>, name: &str) -> (i64, String, String) {
        let resp = handle_register(
            State(state.clone()),
            axum::http::HeaderMap::new(),
            ConnectInfo("127.0.0.1:12345".parse().unwrap()),
            Json(RegisterRequest {
                username: name.into(),
                email: None,
                password: "password123".into(),
                handle: Some(name.into()),
                invite_token: None,
                community_name: None,
                starter_channels: None, default_retention: None, who_can_join: None,
            }),
        )
        .await
        .unwrap();
        (resp.0.user.id, resp.0.access_token.clone(), resp.0.refresh_token.clone())
    }

    async fn login_for_refresh(state: &Arc<AppState>, name: &str, password: &str) -> (String, String) {
        let resp = handle_login(
            State(state.clone()),
            caller(),
            Json(LoginRequest { username: name.into(), password: password.into() }),
        )
        .await
        .unwrap();
        (resp.0.access_token.clone(), resp.0.refresh_token.clone())
    }

    async fn access_revoked(state: &Arc<AppState>, token: &str) -> bool {
        let claims = decode_token(token, &state.config.jwt_secret).await.unwrap();
        state.is_token_revoked(&claims.jti, claims.sub.parse().unwrap(), claims.iat).await
    }

    async fn refresh_jti(state: &Arc<AppState>, token: &str) -> String {
        decode_token(token, &state.config.jwt_secret).await.unwrap().jti
    }

    #[tokio::test]
    async fn refresh_after_own_password_change_does_not_sign_out_everywhere() {
        let (_dir, state) = make_test_state().await;
        let (uid, access1, refresh1) = register_for_refresh(&state, "pwchange").await;
        let auth = AuthUser::from_claims(decode_token(&access1, &state.config.jwt_secret).await.unwrap()).unwrap();
        handle_change_password(State(state.clone()), auth, Json(ChangePasswordRequest {
            current_password: "password123".into(),
            new_password: "password456".into(),
        }))
        .await
        .unwrap();
        // A device signed in after the change.
        let (access2, refresh2) = login_for_refresh(&state, "pwchange", "password456").await;
        let watermark = state.revocations.read().await.account_watermark(uid);
        let refresh1_jti = refresh_jti(&state, &refresh1).await;

        match handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh1 })).await {
            Err(AppError::Unauthorized(msg)) => assert!(
                !msg.contains("reuse detected"),
                "an out-of-date refresh token is not theft: {msg}"
            ),
            Err(other) => panic!("expected Unauthorized, got {other:?}"),
            Ok(_) => panic!("refresh token older than the password change must be refused"),
        }
        assert_eq!(state.revocations.read().await.account_watermark(uid), watermark);
        assert!(!state.revocations.read().await.jtis.contains_key(&refresh1_jti));
        assert!(!access_revoked(&state, &access2).await, "the device signed in after the change stays signed in");
        handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh2 }))
            .await
            .expect("the newer device can still refresh");
    }

    #[tokio::test]
    async fn refresh_after_sign_everyone_out_is_refused_without_a_new_cut_off() {
        let (_dir, state) = make_test_state().await;
        let (uid, _access1, refresh1) = register_for_refresh(&state, "globalout").await;
        state.revoke_all_tokens().await.unwrap();
        let (access2, _refresh2) = login_for_refresh(&state, "globalout", "password123").await;
        let floor = state.revocations.read().await.account_watermark(uid).1;

        match handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh1 })).await {
            Err(AppError::Unauthorized(msg)) => assert!(
                !msg.contains("reuse detected"),
                "a refresh token below the global cut-off is not theft: {msg}"
            ),
            Err(other) => panic!("expected Unauthorized, got {other:?}"),
            Ok(_) => panic!("refresh token older than sign-everyone-out must be refused"),
        }
        assert_eq!(state.revocations.read().await.account_watermark(uid).1, floor, "no user floor is written");
        assert!(!access_revoked(&state, &access2).await);
    }

    #[tokio::test]
    async fn reused_refresh_token_below_a_password_cut_off_still_counts_as_reuse() {
        let (_dir, state) = make_test_state().await;
        let (_uid, _access1, refresh1) = register_for_refresh(&state, "reusedpw").await;
        let resp = handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh1.clone() }))
            .await
            .unwrap();
        let auth = AuthUser::from_claims(decode_token(&resp.0.access_token, &state.config.jwt_secret).await.unwrap()).unwrap();
        handle_change_password(State(state.clone()), auth, Json(ChangePasswordRequest {
            current_password: "password123".into(),
            new_password: "password456".into(),
        }))
        .await
        .unwrap();
        let (access3, _refresh3) = login_for_refresh(&state, "reusedpw", "password456").await;

        match handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh1 })).await {
            Err(AppError::Unauthorized(msg)) => assert!(msg.contains("reuse detected"), "{msg}"),
            Err(other) => panic!("expected Unauthorized, got {other:?}"),
            Ok(_) => panic!("a reused refresh token must be refused"),
        }
        // Reuse ends the sign-in the token came from (owner, 11 December);
        // the device signed in after the change is another sign-in and stays.
        assert!(access_revoked(&state, &resp.0.access_token).await, "reuse ends the reused token's sign-in");
        assert!(!access_revoked(&state, &access3).await, "another sign-in stays signed in");
    }

    #[tokio::test]
    async fn reused_refresh_ends_only_its_own_sign_in() {
        use crate::state::RevocationStore;
        let (_dir, state) = make_test_state().await;
        let (uid, access_a, refresh_a) = register_for_refresh(&state, "reusedtab").await;
        let (access_b, refresh_b) = login_for_refresh(&state, "reusedtab", "password123").await;
        let sign_in_a = RevocationStore::sign_in_of(&refresh_jti(&state, &refresh_a).await).map(str::to_owned);
        assert!(sign_in_a.is_some(), "a new sign-in carries its id");
        let resp = handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh_a.clone() }))
            .await
            .unwrap();
        let (access_a2, refresh_a2) = (resp.0.access_token.clone(), resp.0.refresh_token.clone());
        let watermark = state.revocations.read().await.account_watermark(uid);
        // Somebody uses the new pair, so its answer was not lost.
        crate::auth_extractor::authenticate_access_token(&state, &access_a2).await.unwrap();

        match handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh_a })).await {
            Err(AppError::Unauthorized(msg)) => assert!(msg.contains("reuse detected"), "{msg}"),
            Err(other) => panic!("expected Unauthorized, got {other:?}"),
            Ok(_) => panic!("a reused refresh token must be refused"),
        }
        assert!(access_revoked(&state, &access_a).await, "the reused sign-in's old access token is ended");
        assert!(access_revoked(&state, &access_a2).await, "the reused sign-in's newest access token is ended");
        assert!(
            handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh_a2 })).await.is_err(),
            "the reused sign-in's newest refresh token is refused"
        );
        assert!(!access_revoked(&state, &access_b).await, "another sign-in of the same person stays signed in");
        assert_eq!(state.revocations.read().await.account_watermark(uid), watermark, "no account-wide cut-off");
        handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: refresh_b }))
            .await
            .expect("the other sign-in can still refresh");
    }

    #[tokio::test]
    async fn reused_old_style_refresh_still_signs_out_everywhere() {
        use crate::state::RevocationStore;
        let (_dir, state) = make_test_state().await;
        let (uid, _access_a, _refresh_a) = register_for_refresh(&state, "oldstyle").await;
        let (access_b, _refresh_b) = login_for_refresh(&state, "oldstyle", "password123").await;
        let now = Utc::now().timestamp();
        let old_style = encode(
            &Header::default(),
            &JwtClaims {
                sub: uid.to_string(),
                username: "oldstyle".into(),
                is_guest: false,
                exp: now + 30 * 86_400,
                iat: now,
                jti: uuid::Uuid::new_v4().to_string(),
                stepup: false,
                token_type: "refresh".into(),
            },
            &EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        assert_eq!(RevocationStore::sign_in_of(&refresh_jti(&state, &old_style).await), None);
        handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: old_style.clone() }))
            .await
            .expect("the first use of an old-style refresh token works");
        match handle_refresh(State(state.clone()), Json(RefreshRequest { refresh_token: old_style })).await {
            Err(AppError::Unauthorized(msg)) => {
                assert_eq!(msg, "token reuse detected; all sessions revoked")
            }
            Err(other) => panic!("expected Unauthorized, got {other:?}"),
            Ok(_) => panic!("a reused refresh token must be refused"),
        }
        assert!(access_revoked(&state, &access_b).await, "an old-style token keeps the account-wide response");
    }

    #[tokio::test]
    async fn refresh_expired_token_rejected() {
        let (_dir, state) = make_test_state().await;

        // Manually create an expired refresh token
        let claims = JwtClaims {
            sub: "999".into(),
            username: "expireduser".into(),
            is_guest: false,
            exp: 1, // expired long ago
            iat: 1,
            jti: "expired-jti".into(),
            stepup: false,
            token_type: "refresh".into(),
        };
        let expired_token = encode(
            &Header::default(),
            &claims,
            &EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        )
        .unwrap();

        let refresh_req = RefreshRequest {
            refresh_token: expired_token,
        };
        let err = handle_refresh(State(state), Json(refresh_req))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Unauthorized(_)));
    }
}
