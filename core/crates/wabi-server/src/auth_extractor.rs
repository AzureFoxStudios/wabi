use axum::{
    extract::{FromRequestParts, State},
    http::{header::AUTHORIZATION, request::Parts},
    response::{IntoResponse, Response},
};
use jsonwebtoken::{decode, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::app_router::TimeLimit;
use crate::error::AppError;
use crate::state::AppState;
use wabidb::engine::wabi_store::WabiStore;

/// Header carrying a short-lived step-up token (issued by POST /api/auth/stepup)
/// that must accompany destructive admin operations.
pub const STEPUP_HEADER: &str = "x-stepup-token";

/// Lifetime of a step-up token, in seconds.
pub const STEPUP_TTL_SECONDS: i64 = 600;

/// Lifetimes of session tokens, in seconds. `JwtClaims::known_lifetime` works out
/// from them when a refresh token was made: with a shorter one, refresh tokens
/// already handed out would be refused once.
pub(crate) const ACCESS_TTL_SECONDS: i64 = 15 * 60;
pub(crate) const REFRESH_TTL_SECONDS: i64 = 30 * 24 * 3600;
pub(crate) const GUEST_REFRESH_TTL_SECONDS: i64 = 24 * 3600;

impl JwtClaims {
    /// How long before its `exp` this token was certainly made. Exact for a
    /// refresh token. 0 for access and step-up tokens, which are gone within
    /// minutes: they stand out only when they claim to be made after they expire.
    pub(crate) fn known_lifetime(&self) -> i64 {
        match (self.token_type.as_str(), self.is_guest) {
            ("refresh", true) => GUEST_REFRESH_TTL_SECONDS,
            ("refresh", false) => REFRESH_TTL_SECONDS,
            _ => 0,
        }
    }
}

/// When a step-up token was really made. Its `iat` is raised to a sign-out
/// cutoff that lies ahead of the clock (after a restore), its `exp` never is.
/// Never later than `iat`, so "made in the last two minutes" is never looser
/// than counting from `iat`.
pub(crate) fn stepup_made_at(iat: i64, exp: i64) -> i64 {
    iat.min(exp.saturating_sub(STEPUP_TTL_SECONDS))
}

/// The one answer every valid bot key gets while bots are paused. It names both
/// causes, so it stays true when the settings file is damaged. The connectors
/// (`helpers/wabi-project`, `scripts/wabi-project-*.mjs`) compare it word for
/// word: change it there too.
pub const BOTS_PAUSED_MESSAGE: &str = "Bots are paused on this server: its owner turned the pause on, or the server cannot read its settings file. Nothing was deleted; this key works again once bots are resumed.";

pub(crate) fn bots_paused_refusal() -> AppError {
    AppError::Forbidden(BOTS_PAUSED_MESSAGE.into())
}

/// What stops a bot whose key is good: the pause for all bots, and for a member's
/// AI also its own pause, its retirement and its keeper's standing
/// (`member_ai::require_working`). Takes no lock that a held bot credential or a
/// queued rotation could wait for.
pub(crate) async fn refuse_stopped_bot(state: &AppState, bot: u64) -> Result<(), AppError> {
    if state.bots_paused().await {
        return Err(bots_paused_refusal());
    }
    crate::member_ai::require_working(state, bot).await
}

/// Requests now running as a bot, from sign-in to answer: on a bot key, or from
/// the app of an AI invite (`api/ai_connect.rs`). A pause waits for
/// them, because not every write takes the credential guard.
#[derive(Clone, Default)]
pub(crate) struct BotRequests(Arc<std::sync::atomic::AtomicUsize>);

pub(crate) struct BotRequestLease(BotRequests);

impl BotRequests {
    pub(crate) fn enter(&self) -> BotRequestLease {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        BotRequestLease(self.clone())
    }

    pub(crate) fn running(&self) -> usize {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl Drop for BotRequestLease {
    fn drop(&mut self) {
        self.0 .0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Where the extractors leave a bot request's lease, so that it lasts until
/// the handler has answered, and who signed in. Put there by `signed_in_body_middleware`.
#[derive(Clone, Default)]
struct RequestSlot {
    lease: Arc<std::sync::OnceLock<BotRequestLease>>,
    /// Who signed in, a person or a bot, before the body arrived.
    signed_in: Arc<std::sync::OnceLock<AuthUser>>,
    /// Why the body ended badly, so the handler never got it: the sign-in had
    /// ended meanwhile, bots were paused, or this one was stopped.
    refused: Arc<std::sync::Mutex<Option<AppError>>>,
    /// The request brings a file (`FILE_SIGN_IN_SECS`).
    file: bool,
    /// Held from when the handler begins until it has answered, while the request changes
    /// the server's rules (`changes_the_rules`): no change of owner comes in between.
    rule: Arc<std::sync::Mutex<Option<tokio::sync::OwnedRwLockReadGuard<()>>>>,
}

/// Whether a request goes to one of the doors for the server's own settings. Who owns the
/// server is asked there once, at the beginning; a save that then had to wait would land
/// under the next owner. Not the handover itself, which waits for all of these, and not what
/// the owner does to bots: that holds the owner itself (`owner_bot_operation`).
fn changes_the_rules(method: &axum::http::Method, path: &str) -> bool {
    const DOORS: &[&str] = &["/admin/", "/server-center/", "/invites", "/nodes", "/boosters", "/ai-connections", "/voice-policy", "/payments", "/addons", "/media", "/lan", "/channels"];
    let path = path.strip_prefix("/api").unwrap_or(path);
    !method.is_safe() && path != "/admin/transfer-ownership" && !path.starts_with("/addons/lore/") && path != "/media/livekit/token" && DOORS.iter().any(|door| path.starts_with(door))
}

async fn hold_the_owner(state: &AppState, slot: &RequestSlot) {
    let held = state.owner_handover.rule_saves.clone().read_owned().await;
    *slot.rule.lock().unwrap_or_else(|e| e.into_inner()) = Some(held);
}

/// Every request with a body passes here. A sign-in is checked before the body
/// arrives, so a slow body would carry a write past a ban, a sign-out, a new bot
/// key or a pause on every route that does not check again. The body therefore
/// ends well only if whoever signed in still may (`AuthUser::admit_current`) by
/// then. A part of a long upload shows no sign-in here and is not concerned
/// (owner's answer 46). A bot's request is counted (`BotRequests`) until its
/// handler answers.
///
/// A file may take as long as it needs while it goes on arriving
/// (`TimeLimit::PACE`); its sign-in is asked for again on the way, so a ban does
/// not wait for its end.
///
/// A body that is not there when the request's time is up ends as well. The
/// handler runs as a task of its own (`instance_operations`), which the time
/// limit on the answer does not reach: it would wait for ever.
///
/// The check waits for the sign-ins, so no handler may read its body while it
/// holds them.
pub(crate) async fn signed_in_body_middleware(
    State(state): State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let slot = RequestSlot { file: crate::app_router::carries_a_file(&request), ..RequestSlot::default() };
    let response = answer_with_body(state.clone(), slot.clone(), request, next).await;
    match slot.signed_in.get() {
        Some(user) => state.unsent_answers.hold(user.user_id, response).await,
        None => response,
    }
}

async fn answer_with_body(
    state: Arc<AppState>,
    slot: RequestSlot,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let file = slot.file;
    let limit = request.extensions().get::<TimeLimit>().cloned()
        .unwrap_or_else(|| TimeLimit::start(crate::app_router::api_time_limit()));
    let (mut parts, body) = request.into_parts();
    parts.extensions.insert(slot.clone());
    let rule = changes_the_rules(&parts.method, parts.uri.path());
    if axum::body::HttpBody::is_end_stream(&body) {
        if rule { hold_the_owner(&state, &slot).await; }
        let response = next.run(axum::extract::Request::from_parts(parts, body)).await;
        drop(slot.rule.lock().unwrap_or_else(|e| e.into_inner()).take());
        return response;
    }
    let arriving = Arriving { rule, body: body.into_data_stream(), limit, file, wait: state.instance_operations.body_wait(), since_the_step: 0, asked: tokio::time::Instant::now(), state, slot: slot.clone() };
    let body = axum::body::Body::from_stream(futures::stream::unfold(Some(arriving), |arriving| async move { arriving?.next().await }));
    // That wrapped an error twice, and "too large" would not be known by it any more.
    let body = axum::body::Body::new(http_body_util::BodyExt::map_err(body, bare_error));
    let response = next.run(axum::extract::Request::from_parts(parts, body)).await;
    drop(slot.rule.lock().unwrap_or_else(|e| e.into_inner()).take());
    let refused = slot.refused.lock().unwrap_or_else(|e| e.into_inner()).take();
    refused.map_or(response, IntoResponse::into_response)
}

/// How often the sign-in of a file on its way is asked for again.
const ASK_AGAIN: std::time::Duration = std::time::Duration::from_secs(1);
/// How long a sign-in that was good when a file began to arrive stays good for
/// this one request. It lasts 15 minutes, which a large file outlasts on a slow
/// line; a ban, a sign-out and a stopped bot still end it (owner's answer 46).
const FILE_SIGN_IN_SECS: i64 = 24 * 60 * 60;

/// A request body on its way in, for `signed_in_body_middleware`.
struct Arriving {
    /// `changes_the_rules`. Asked for when the body is there: a slow one holds up no handover.
    rule: bool,
    body: axum::body::BodyDataStream,
    limit: TimeLimit,
    file: bool,
    wait: crate::instance_operations::BodyWait,
    /// What a file has brought since its time was last extended.
    since_the_step: usize,
    /// When the sign-in was last asked for.
    asked: tokio::time::Instant,
    state: Arc<AppState>,
    slot: RequestSlot,
}

impl Arriving {
    async fn next(mut self) -> Option<(Result<axum::body::Bytes, axum::BoxError>, Option<Self>)> {
        let next = tokio::time::timeout_at(self.limit.ends(), futures::StreamExt::next(&mut self.body));
        // The time a checkpoint takes is not the sender's.
        let part = match self.wait.until(next, || self.limit.give(self.limit.step * 10)).await {
            Err(_) => {
                self.limit.is_over();
                return Some((Err("the request did not arrive in time".into()), None));
            }
            // The error itself, not one more wrapping of it: "too large" is known by it.
            Ok(Some(Err(error))) => return Some((Err(bare_error(error)), None)),
            Ok(Some(Ok(part))) => part,
            Ok(None) => {
                // To store a large file takes its time too, and "failed" for one that
                // arrived would be wrong.
                if self.file { self.limit.give(self.limit.step * 10); }
                if self.rule { hold_the_owner(&self.state, &self.slot).await; }
                return no_longer(&self.state, &self.slot).await.map(|refused| (Err(refused), None));
            }
        };
        if self.file {
            self.since_the_step += part.len();
            if self.since_the_step >= TimeLimit::PACE {
                self.since_the_step = 0;
                self.limit.give(self.limit.step);
            }
            if self.asked.elapsed() >= ASK_AGAIN {
                self.asked = tokio::time::Instant::now();
                if let Some(refused) = no_longer(&self.state, &self.slot).await { return Some((Err(refused), None)); }
            }
        }
        Some((Ok(part), Some(self)))
    }
}

/// Set when whoever signed in may no longer. Nobody signed in, or not well: the
/// handler says so itself.
async fn no_longer(state: &AppState, slot: &RequestSlot) -> Option<axum::BoxError> {
    let refusal = slot.signed_in.get()?.admit_current(state).await.err()?;
    *slot.refused.lock().unwrap_or_else(|e| e.into_inner()) = Some(refusal);
    Some("this sign-in has ended".into())
}

/// What an axum error wraps, however often.
fn bare_error(error: axum::Error) -> axum::BoxError {
    let mut error = error.into_inner();
    loop {
        match error.downcast::<axum::Error>() {
            Ok(inner) => error = inner.into_inner(),
            Err(bare) => return bare,
        }
    }
}

/// For a sign-in that another extractor checked: it has to hold until the body is
/// there, as any other (`signed_in_body_middleware`).
pub(crate) fn remember_sign_in(parts: &Parts, user: &AuthUser) {
    if let Some(slot) = parts.extensions.get::<RequestSlot>() {
        let _ = slot.signed_in.set(user.clone());
    }
}

/// `bot_auth_user` for a request: counted before the pause is asked, so a pause
/// either refuses this request or waits for it.
async fn bot_request_user(
    state: &AppState,
    parts: &Parts,
    token: &str,
) -> Result<Option<AuthUser>, AppError> {
    let lease = state.bot_requests.enter();
    let user = bot_auth_user(state, token).await?;
    if let (Some(user), Some(slot)) = (&user, parts.extensions.get::<RequestSlot>()) {
        let _ = slot.lease.set(lease);
        let _ = slot.signed_in.set(user.clone());
    }
    Ok(user)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: String,
    pub username: String,
    pub is_guest: bool,
    pub exp: i64,
    pub iat: i64,
    #[serde(default)]
    pub jti: String,
    /// True only for tokens minted by the step-up endpoint (re-verified password).
    /// Decodes to `false` for ordinary tokens, which never carry this claim.
    #[serde(default)]
    pub stepup: bool,
    /// Token type: "access" or "refresh". Missing = legacy access token (backward compat).
    #[serde(default)]
    pub token_type: String,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: i64,
    pub username: String,
    pub is_guest: bool,
    /// Account token ID, or the SHA-256 fingerprint of an opaque bot token.
    /// Bot credentials never use account JWT revocation floors.
    pub jti: String,
    /// The token's own `exp` (unix seconds) — carried so logout can store a
    /// prunable expiry with the revoked jti instead of an immortal entry.
    pub exp: i64,
    /// Issuance time retained for rechecking a credential at a mutation boundary.
    pub iat: i64,
    /// True when authenticated with an opaque `Bot <token>` credential.
    pub is_bot: bool,
}

enum CurrentCredentialGuard {
    Account {
        _guard: tokio::sync::OwnedRwLockReadGuard<crate::state::RevocationStore>,
    },
    Bot {
        _guard: crate::bot_registry::BotCredentialGuard,
    },
}

/// Retained proof for a mutation admitted after its body/membership wait.
pub(crate) struct CurrentAuthorizationGuard {
    _credential: CurrentCredentialGuard,
}

impl CurrentAuthorizationGuard {
    /// The second (unix) an account's credentials must not be older than: the
    /// later of the global and its own sign-out. 0 for a bot key, which no
    /// sign-out cutoff applies to.
    pub(crate) fn sign_out_cutoff(&self, user_id: i64) -> u64 {
        match &self._credential {
            CurrentCredentialGuard::Account { _guard: guard } => {
                let (epoch, floor) = guard.account_watermark(user_id);
                epoch.max(floor)
            }
            CurrentCredentialGuard::Bot { .. } => 0,
        }
    }

    /// Use the retained registry snapshot for bot callers. Reacquiring a
    /// reader would wait behind rotation while still holding its first reader.
    pub(crate) async fn is_bot_user(&self, state: &AppState, user_id: u64) -> bool {
        match &self._credential {
            CurrentCredentialGuard::Account { .. } => state.bot_registry.is_bot(user_id).await,
            CurrentCredentialGuard::Bot { _guard: guard } => guard.is_bot_user(user_id),
        }
    }

    /// Validate an already signature-checked step-up proof at the mutation
    /// boundary without reacquiring a reader behind a pending denial writer.
    pub(crate) fn validate_stepup(
        &self,
        claims: &JwtClaims,
        expected_user_id: i64,
    ) -> Result<(), AppError> {
        validate_stepup_claims(claims, expected_user_id)?;
        let CurrentCredentialGuard::Account { _guard: guard } = &self._credential else {
            return Err(AppError::Unauthorized(
                "Account step-up authentication required".into(),
            ));
        };
        if claims.exp.saturating_add(60) < chrono::Utc::now().timestamp() {
            return Err(AppError::Unauthorized("Step-up proof expired".into()));
        }
        if guard.is_revoked(&claims.jti, expected_user_id, claims.iat)
            || guard.from_before_a_restore(expected_user_id, claims.iat, claims.exp, claims.known_lifetime())
        {
            return Err(AppError::Unauthorized(
                "step-up token has been revoked; re-authenticate".into(),
            ));
        }
        Ok(())
    }

    /// The owned worker holds authorization through admitted durable work,
    /// even when its request disappears. Move any membership guard into the
    /// supplied future too, preserving membership -> credentials lock order.
    pub(crate) async fn run<T, Fut>(self, state: &AppState, operation: Fut) -> Result<T, AppError>
    where
        T: Send + 'static,
        Fut: std::future::Future<Output = Result<T, AppError>> + Send + 'static,
    {
        state
            .instance_operations
            .spawn(async move {
                let _authorization = self;
                operation.await
            })
            .await
            .map_err(|_| AppError::Internal("Authorized mutation task failed".into()))?
    }
}

impl AuthUser {
    pub fn from_claims(claims: JwtClaims) -> Result<Self, AppError> {
        let user_id = claims
            .sub
            .parse::<i64>()
            .map_err(|_| AppError::Unauthorized("invalid user_id in token".into()))?;
        Ok(Self {
            user_id,
            username: claims.username,
            is_guest: claims.is_guest,
            jti: claims.jti,
            exp: claims.exp,
            iat: claims.iat,
            is_bot: false,
        })
    }

    /// For a write that takes no credential guard: refuse a bot whose request
    /// signed in, then waited for a body or a lock while bots were paused or this
    /// one was stopped. A person is never refused here.
    pub(crate) async fn refuse_paused_bot(&self, state: &AppState) -> Result<(), AppError> {
        if self.is_bot {
            refuse_stopped_bot(state, self.user_id as u64).await?;
        }
        Ok(())
    }

    /// Recheck the original credential after a body or membership wait. Hold
    /// the returned proof through the complete mutation, using `run` when its
    /// durable command can continue after caller cancellation.
    pub(crate) async fn admit_current(
        &self,
        state: &AppState,
    ) -> Result<CurrentAuthorizationGuard, AppError> {
        let denied = || AppError::Unauthorized("Credential is no longer valid".into());
        if self.user_id <= 0 {
            return Err(denied());
        }
        if self.is_bot {
            let guard = state.bot_registry.admit_fingerprint(self.user_id as u64, &self.jti).await;
            return self.admit_bot(state, guard).await;
        }
        let credential = {
            let guard = state.revocations.clone().read_owned().await;
            if self.iat < 0
                || self.exp.saturating_add(60) < chrono::Utc::now().timestamp()
                || guard.is_revoked(&self.jti, self.user_id, self.iat)
            {
                return Err(denied());
            }
            // Scoped Lore extraction historically used a shortened identifier.
            // Check that denial under this already-held reader, never by
            // reacquiring a reader behind a queued credential writer.
            if let Some(hash) = self.jti.strip_prefix("lore-token:") {
                if hash.len() != 64
                    || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                    || guard.is_revoked(
                        &format!("lore-token:{}", &hash[..12]),
                        self.user_id,
                        self.iat,
                    )
                {
                    return Err(denied());
                }
            }
            ensure_human_principal(state, self.user_id).await?;
            CurrentCredentialGuard::Account { _guard: guard }
        };
        self.unless_banned(state, credential).await
    }

    /// `admit_current` for a bot, by somebody who holds a lock that others wait for while
    /// they hold a sign-in or a key. `None`: a key is being changed, so this would wait.
    pub(crate) async fn try_admit_current_bot(&self, state: &AppState) -> Option<Result<CurrentAuthorizationGuard, AppError>> {
        if self.user_id <= 0 || !self.is_bot {
            return Some(Err(AppError::Unauthorized("Credential is no longer valid".into())));
        }
        let guard = state.bot_registry.try_admit_fingerprint(self.user_id as u64, &self.jti)?;
        Some(self.admit_bot(state, guard).await)
    }

    async fn admit_bot(&self, state: &AppState, guard: Option<crate::bot_registry::BotCredentialGuard>) -> Result<CurrentAuthorizationGuard, AppError> {
        let guard = guard.ok_or_else(|| AppError::Unauthorized("Credential is no longer valid".into()))?;
        ensure_active_principal(state, self.user_id).await?;
        // Asked after the guard is taken: a pause saved before this line is
        // seen here, and one saved after it waits for this guard. It reads
        // only the settings file and memory, so it cannot hang behind a
        // rotation queued on the guard.
        refuse_stopped_bot(state, self.user_id as u64).await?;
        self.unless_banned(state, CurrentCredentialGuard::Bot { _guard: guard }).await
    }

    async fn unless_banned(&self, state: &AppState, credential: CurrentCredentialGuard) -> Result<CurrentAuthorizationGuard, AppError> {
        let blacklist = state
            .get_blacklist()
            .await
            .ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?;
        if blacklist.is_user_banned(self.user_id).await.is_some() {
            return Err(blacklist.refusal("Credential is no longer valid"));
        }
        Ok(CurrentAuthorizationGuard {
            _credential: credential,
        })
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct OptionalAuthUser(pub Option<AuthUser>);

pub async fn decode_token(token: &str, jwt_secret: &str) -> Result<JwtClaims, AppError> {
    let key = DecodingKey::from_secret(jwt_secret.as_bytes());
    let mut validation = Validation::default();
    validation.validate_exp = true;
    validation.leeway = 60;

    decode::<JwtClaims>(token, &key, &validation)
        .map(|data| data.claims)
        .map_err(|e| AppError::Unauthorized(format!("invalid token: {}", e)))
}

/// Account bearer authentication shared by HTTP and the call-state socket.
/// Scoped tool, refresh and step-up credentials are not access credentials.
pub async fn authenticate_access_token(
    state: &AppState,
    token: &str,
) -> Result<AuthUser, AppError> {
    let claims = decode_token(token, &state.config.jwt_secret).await?;
    if !matches!(claims.token_type.as_str(), "" | "access") || claims.stepup {
        return Err(AppError::Unauthorized(
            "Account access token required".into(),
        ));
    }
    let uid = claims.sub.parse::<i64>().unwrap_or(0);
    if uid <= 0 || claims.iat < 0 || !state.accepts_access_token(&claims, uid).await {
        return Err(AppError::Unauthorized(
            "Invalid or revoked account token".into(),
        ));
    }
    let username = current_human_name(state, uid).await?;
    let blacklist = state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?;
    if blacklist.is_user_banned(uid).await.is_some() {
        return Err(blacklist.refusal("Account banned from this server"));
    }
    // The name in the token is the one at sign-in. After a rename somebody else
    // may carry it, so what is published goes under the name of today.
    Ok(AuthUser { username, ..AuthUser::from_claims(claims)? })
}

/// A valid signature cannot authenticate a deleted or inactive account.
/// Password-less guest and bot rows are legitimate principals.
pub(crate) async fn ensure_active_principal(
    state: &AppState,
    user_id: i64,
) -> Result<(), AppError> {
    active_name(state, user_id).await.map(|_| ())
}

async fn active_name(state: &AppState, user_id: i64) -> Result<String, AppError> {
    if user_id <= 0 {
        return Err(AppError::Unauthorized("Invalid account".into()));
    }
    match state.wdb.get_user(user_id as u64).await? {
        Some(user) if user.is_active => Ok(user.username),
        _ => Err(AppError::Unauthorized("Account is unavailable".into())),
    }
}

/// Bot registration is sticky across rotation/disable. It must not be
/// bypassed by supplying a signed human JWT for the same database user ID.
pub(crate) async fn ensure_human_principal(state: &AppState, user_id: i64) -> Result<(), AppError> {
    current_human_name(state, user_id).await.map(|_| ())
}

/// `ensure_human_principal`, and the name the account carries now.
pub(crate) async fn current_human_name(state: &AppState, user_id: i64) -> Result<String, AppError> {
    let name = active_name(state, user_id).await?;
    if state.bot_registry.is_bot(user_id as u64).await {
        return Err(AppError::Unauthorized(
            "Human account authentication required".into(),
        ));
    }
    Ok(name)
}

/// Resolve a `Bot <opaque-token>` credential against the bot registry and
/// build the corresponding `AuthUser`. Returns Ok(None) for unknown/disabled
/// tokens, Err when the bot account row cannot be loaded or the bot is stopped
/// (`refuse_stopped_bot`).
///
/// The one place a bot key becomes an account. The owner's `bots_paused` switch
/// is enforced here and again in `admit_current`. Do not parse "Bot " or call
/// `BotRegistry::authenticate` anywhere else: a new way in for a bot key must
/// come through here, or a pause does not stop it. The pause is asked last, so
/// an unknown, disabled or banned key is told nothing about it.
pub(crate) async fn bot_auth_user(app_state: &AppState, token: &str) -> Result<Option<AuthUser>, AppError> {
    let Some(bot_user_id) = app_state.bot_registry.authenticate(token).await else {
        return Ok(None);
    };
    let blacklist = app_state
        .get_blacklist()
        .await
        .ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?;
    if blacklist.is_user_banned(bot_user_id as i64).await.is_some() {
        // A bot that hears "wrong key" may stop for good.
        if blacklist.only_the_owner_gets_in() { return Err(blacklist.refusal("")); }
        return Ok(None);
    }
    let username = match app_state.wdb.get_user(bot_user_id).await {
        Ok(Some(user)) if user.is_active => user.username,
        Ok(Some(_)) => return Ok(None),
        Ok(None) => return Ok(None),
        Err(e) => {
            return Err(AppError::Internal(format!(
                "failed to load bot user {bot_user_id}: {e}"
            )));
        }
    };
    app_state.member_ais.refresh();
    match refuse_stopped_bot(app_state, bot_user_id).await {
        Ok(()) => {}
        // Its keeper is banned or gone: answered like a banned bot.
        Err(AppError::Unauthorized(_)) => return Ok(None),
        Err(error) => return Err(error),
    }
    let key = crate::bot_registry::BotRegistry::hash_token(token);
    app_state.member_ai_use.note(bot_user_id, &key);
    Ok(Some(AuthUser {
        user_id: bot_user_id as i64,
        username,
        is_guest: false,
        jti: key,
        exp: i64::MAX,
        iat: 0,
        is_bot: true,
    }))
}

impl<S> FromRequestParts<S> for AuthUser
where
    S: Send + Sync,
    Arc<AppState>: axum::extract::FromRef<S>,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let State(app_state): State<Arc<AppState>> =
            State::from_request_parts(parts, state).await.map_err(|_| {
                AppError::Internal("failed to extract app state".into()).into_response()
            })?;

        let auth_header = parts
            .headers
            .get(AUTHORIZATION)
            .ok_or_else(|| {
                AppError::Unauthorized("missing authorization header".into()).into_response()
            })?
            .to_str()
            .map_err(|_| {
                AppError::Unauthorized("invalid authorization header".into()).into_response()
            })?;

        // Bot credentials: `Bot <opaque-token>` — resolved against the bot
        // registry, never a JWT. The token only ever authenticates the bot
        // account it was minted for.
        if let Some(bot_token) = auth_header.strip_prefix("Bot ") {
            return match bot_request_user(&app_state, parts, bot_token).await {
                Ok(Some(auth)) => Ok(auth),
                Ok(None) => Err(AppError::Unauthorized("invalid bot token".into()).into_response()),
                Err(e) => Err(e.into_response()),
            };
        }

        let token = auth_header.strip_prefix("Bearer ").ok_or_else(|| {
            AppError::Unauthorized("missing Bearer prefix".into()).into_response()
        })?;

        // Account authentication accepts JWTs only here. Scoped external-tool
        // credentials must opt in through api::lore_auth, never this extractor.
        let mut user = authenticate_access_token(&app_state, token)
            .await
            .map_err(IntoResponse::into_response)?;
        if parts.extensions.get::<RequestSlot>().is_some_and(|slot| slot.file) {
            user.exp = user.exp.max(chrono::Utc::now().timestamp() + FILE_SIGN_IN_SECS);
        }
        remember_sign_in(parts, &user);
        Ok(user)
    }
}

impl<S> FromRequestParts<S> for OptionalAuthUser
where
    S: Send + Sync,
    Arc<AppState>: axum::extract::FromRef<S>,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let State(app_state): State<Arc<AppState>> =
            State::from_request_parts(parts, state).await.map_err(|_| {
                AppError::Internal("failed to extract app state".into()).into_response()
            })?;

        let Some(auth_header) = parts.headers.get(AUTHORIZATION) else {
            return Ok(OptionalAuthUser(None));
        };

        let auth_str = match auth_header.to_str() {
            Ok(s) => s,
            Err(_) => return Ok(OptionalAuthUser(None)),
        };

        let Some(token) = auth_str.strip_prefix("Bearer ") else {
            // Also accept `Bot <opaque-token>` credentials.
            if let Some(bot_token) = auth_str.strip_prefix("Bot ") {
                return match bot_request_user(&app_state, parts, bot_token).await {
                    Ok(user) => Ok(OptionalAuthUser(user)),
                    // A paused bot is told so, not treated as a visitor. Every
                    // other failure stays "not signed in".
                    Err(AppError::Forbidden(message)) if message == BOTS_PAUSED_MESSAGE => {
                        Err(bots_paused_refusal().into_response())
                    }
                    Err(error) if crate::member_ai::is_told(&error) => Err(error.into_response()),
                    Err(_) => Ok(OptionalAuthUser(None)),
                };
            }
            return Ok(OptionalAuthUser(None));
        };

        Ok(OptionalAuthUser(
            authenticate_access_token(&app_state, token).await.ok(),
        ))
    }
}

/// Verify a step-up token: a valid, non-expired, non-revoked JWT whose `stepup` claim is true
/// and whose subject matches `expected_user_id`. Used to gate destructive admin
/// operations so that a stolen long-lived bearer token alone is not enough.
pub async fn verify_stepup_token(
    state: &AppState,
    token: &str,
    expected_user_id: i64,
) -> Result<(), AppError> {
    let claims = decode_token(token, &state.config.jwt_secret).await?;
    validate_stepup_claims(&claims, expected_user_id)?;
    let sub = expected_user_id;
    if state.is_session_token_refused(&claims, sub).await {
        return Err(AppError::Unauthorized(
            "step-up token has been revoked; re-authenticate".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_stepup_claims(
    claims: &JwtClaims,
    expected_user_id: i64,
) -> Result<(), AppError> {
    if !claims.stepup || !matches!(claims.token_type.as_str(), "" | "access") || claims.is_guest {
        return Err(AppError::Unauthorized(
            "not a step-up token (re-authenticate via /api/auth/stepup)".into(),
        ));
    }
    let sub = claims
        .sub
        .parse::<i64>()
        .map_err(|_| AppError::Unauthorized("invalid user_id in token".into()))?;
    if sub <= 0 || sub != expected_user_id || claims.iat < 0 {
        return Err(AppError::Unauthorized(
            "step-up token subject does not match authenticated user".into(),
        ));
    }
    Ok(())
}

#[allow(dead_code)]
pub async fn extract_user_id(
    headers: &axum::http::HeaderMap,
    jwt_secret: &str,
) -> Result<i64, AppError> {
    let auth = headers
        .get(AUTHORIZATION)
        .ok_or_else(|| AppError::Unauthorized("missing authorization header".into()))?
        .to_str()
        .map_err(|_| AppError::Unauthorized("invalid authorization header".into()))?;
    let token = auth
        .strip_prefix("Bearer ")
        .ok_or_else(|| AppError::Unauthorized("missing Bearer prefix".into()))?;
    let claims = decode_token(token, jwt_secret).await?;
    claims
        .sub
        .parse::<i64>()
        .map_err(|_| AppError::Unauthorized("invalid user_id in token".into()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_step_up_is_as_old_as_its_real_making() {
        use super::stepup_made_at;
        let made = 1_800_000_000;
        assert_eq!(stepup_made_at(made, made + 600), made);
        assert_eq!(stepup_made_at(made + 3600, made + 600), made);
        // From a build with another lifetime: never looser than counting from iat.
        assert_eq!(stepup_made_at(made, made + 900), made);
        assert_eq!(stepup_made_at(made, made + 300), made - 300);
    }

    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};

    async fn state(secret: &str) -> (tempfile::TempDir, AppState) {
        use crate::config::{LoreAddonConfig, ServerConfig, ServerRole};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let state = AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: secret.into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "stepup-test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap();
        (dir, state)
    }

    fn make_token(secret: &str, sub: &str, stepup: bool) -> String {
        let claims = JwtClaims {
            sub: sub.to_string(),
            username: "tester".into(),
            is_guest: false,
            exp: 9_999_999_999, // far-future; keeps test independent of clocks
            iat: 1,
            jti: "test-jti".into(),
            stepup,
            token_type: "access".into(),
        };
        encode(
            &Header::default(),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn queued_admission_rechecks_account_expiry_denials_bans_and_current_principal() {
        for scope in ["token", "user", "global", "expired", "ban", "deleted"] {
            let secret = "current-admission-fixture";
            let (_directory, state) = state(secret).await;
            let uid = state
                .wdb
                .create_user("current-account", None, "hash")
                .await
                .unwrap();
            let token = make_token(secret, &uid.to_string(), false);
            let mut auth = authenticate_access_token(&state, &token).await.unwrap();
            drop(auth.admit_current(&state).await.unwrap());
            match scope {
                "token" => state
                    .revoke_token_with_exp(auth.jti.clone(), auth.exp)
                    .await
                    .unwrap(),
                "user" => state.revoke_user(uid as i64).await.unwrap(),
                "global" => state.revoke_all_tokens().await.unwrap(),
                "expired" => auth.exp = chrono::Utc::now().timestamp() - 61,
                "ban" => state
                    .get_blacklist()
                    .await
                    .unwrap()
                    .add_user(uid as i64, "fixture", None)
                    .await
                    .unwrap(),
                "deleted" => state.wdb.delete_user(uid).await.unwrap(),
                _ => unreachable!(),
            }
            assert!(
                matches!(
                    auth.admit_current(&state).await,
                    Err(AppError::Unauthorized(_))
                ),
                "accepted stale {scope} proof"
            );
        }
    }

    /// Signed in, then its keeper paused it, was banned, or the owner retired it.
    #[tokio::test]
    async fn held_admission_refused_after_a_member_ai_was_stopped() {
        for stop in ["paused", "retired", "banned"] {
            let (_directory, state) = state("member-ai-admission-fixture").await;
            let keeper = state.wdb.create_user("keeper", None, "hash").await.unwrap();
            let bot = state.wdb.create_user("robin", None, "hash").await.unwrap();
            let (key, _) = state.bot_registry.create(bot).await.unwrap();
            let Ok(Ok(request)) = state.member_ais.ask(keeper, "robin", "") else { panic!("asked") };
            assert!(matches!(state.member_ais.decide(&request, Some(bot), None, 1), Ok(Ok(()))));
            let auth = bot_auth_user(&state, &key).await.unwrap().unwrap();
            drop(auth.admit_current(&state).await.unwrap());
            match stop {
                "paused" => assert!(matches!(state.member_ais.pause(bot, false, true), Ok(Ok(())))),
                "retired" => assert!(matches!(state.member_ais.retire(bot), Ok(Ok(())))),
                _ => state.get_blacklist().await.unwrap().add_user(keeper as i64, "fixture", None).await.unwrap(),
            }
            let why = auth.admit_current(&state).await.err().expect(stop).to_string();
            let expected = match stop {
                "paused" => crate::member_ai::PAUSED_BY_KEEPER,
                "retired" => crate::member_ai::RETIRED,
                _ => "no longer valid",
            };
            assert!(why.contains(expected), "{stop}: {why}");
            assert!(auth.refuse_paused_bot(&state).await.is_err());
            assert!(state.refuse_paused_bot_account(bot as i64).await.is_err());
        }
    }

    #[tokio::test]
    async fn held_account_guard_checks_current_stepup_purpose_expiry_subject_and_denial() {
        let secret = "held-stepup-fixture";
        let (_directory, state) = state(secret).await;
        let uid = state
            .wdb
            .create_user("stepup-account", None, "hash")
            .await
            .unwrap();
        let auth = authenticate_access_token(&state, &make_token(secret, &uid.to_string(), false))
            .await
            .unwrap();
        let mut stepup = decode_token(&make_token(secret, &uid.to_string(), true), secret)
            .await
            .unwrap();
        stepup.jti = "separate-stepup-proof".into();
        let admission = auth.admit_current(&state).await.unwrap();
        admission.validate_stepup(&stepup, uid as i64).unwrap();
        for invalid in ["purpose", "expired", "subject", "guest"] {
            let mut claims = stepup.clone();
            match invalid {
                "purpose" => claims.token_type = "refresh".into(),
                "expired" => claims.exp = chrono::Utc::now().timestamp() - 61,
                "subject" => claims.sub = (uid + 1).to_string(),
                "guest" => claims.is_guest = true,
                _ => unreachable!(),
            }
            assert!(
                admission.validate_stepup(&claims, uid as i64).is_err(),
                "accepted {invalid} proof"
            );
        }
        drop(admission);
        state
            .revoke_token_with_exp(stepup.jti.clone(), stepup.exp)
            .await
            .unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        assert!(admission.validate_stepup(&stepup, uid as i64).is_err());
        drop(admission);
        let bot = state
            .wdb
            .create_user("stepup-service-only", None, "")
            .await
            .unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        let mut service_proof = stepup;
        service_proof.sub = bot.to_string();
        assert!(admission
            .validate_stepup(&service_proof, bot as i64)
            .is_err());
    }

    #[tokio::test]
    async fn held_bot_guard_classifies_members_without_reentering_a_queued_registry_writer() {
        let secret = "held-bot-classification-fixture";
        let (_directory, state) = state(secret).await;
        let state = Arc::new(state);
        let human = state
            .wdb
            .create_user("member-human", None, "hash")
            .await
            .unwrap();
        let bot = state.wdb.create_user("member-bot", None, "").await.unwrap();
        let disabled = state
            .wdb
            .create_user("member-disabled-bot", None, "")
            .await
            .unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        state.bot_registry.create(disabled).await.unwrap();
        state.bot_registry.disable(disabled).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        let writer_state = state.clone();
        let rotation = tokio::spawn(async move { writer_state.bot_registry.rotate(bot).await });
        // A newly requested reader can queue only once the writer is actually
        // waiting behind the admitted reader, not merely spawned.
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let reader = state.bot_registry.authenticate("wbt_queue_probe");
                tokio::pin!(reader);
                if futures::poll!(reader.as_mut()).is_pending() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            assert!(admission.is_bot_user(&state, bot).await);
            assert!(admission.is_bot_user(&state, disabled).await);
            assert!(!admission.is_bot_user(&state, human).await);
            assert!(!admission.is_bot_user(&state, u64::MAX).await);
        })
        .await
        .unwrap();
        assert!(!rotation.is_finished());
        drop(admission);
        tokio::time::timeout(std::time::Duration::from_secs(30), rotation)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .unwrap();
        let human_auth =
            authenticate_access_token(&state, &make_token(secret, &human.to_string(), false))
                .await
                .unwrap();
        let human_guard = human_auth.admit_current(&state).await.unwrap();
        assert!(human_guard.is_bot_user(&state, bot).await);
        assert!(human_guard.is_bot_user(&state, disabled).await);
        assert!(!human_guard.is_bot_user(&state, human).await);
    }

    /// A request that signed in before the pause is refused at its write.
    #[tokio::test]
    async fn a_bot_signed_in_before_the_pause_is_refused_at_its_write() {
        let (directory, state) = state("pause-admission-fixture").await;
        let bot = state.wdb.create_user("late-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        drop(auth.admit_current(&state).await.unwrap());
        std::fs::write(directory.path().join("admin_policies.json"), r#"{"bots_paused":{"paused":true}}"#).unwrap();
        assert!(matches!(
            auth.admit_current(&state).await,
            Err(AppError::Forbidden(message)) if message == BOTS_PAUSED_MESSAGE
        ));
        assert!(!state.bot_registry.credential_write_blocked(), "the refusal keeps no guard");
    }

    /// The pause is asked while a bot credential is held, so it must never wait
    /// on the bot list: behind a queued rotation it would wait for ever.
    #[tokio::test]
    async fn asking_about_the_pause_never_waits_behind_a_queued_rotation() {
        use std::time::Duration;
        let (directory, state) = state("pause-queue-fixture").await;
        let state = Arc::new(state);
        let bot = state.wdb.create_user("held-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        let writer_state = state.clone();
        let rotation = tokio::spawn(async move { writer_state.bot_registry.rotate(bot).await });
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let reader = state.bot_registry.authenticate("wbt_queue_probe");
                tokio::pin!(reader);
                if futures::poll!(reader.as_mut()).is_pending() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the rotation never queued behind the held credential");
        assert!(!tokio::time::timeout(Duration::from_secs(2), state.bots_paused()).await.unwrap());
        std::fs::write(directory.path().join("admin_policies.json"), r#"{"bots_paused":{"paused":true}}"#).unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(2), state.bots_paused()).await.unwrap());
        drop(admission);
        tokio::time::timeout(Duration::from_secs(30), rotation).await.unwrap().unwrap().unwrap().unwrap();
    }

    /// The owner's "paused" means no bot write is still on its way: the answer
    /// waits for one already admitted. People's requests do not wait with it.
    #[tokio::test]
    async fn the_pause_answers_after_an_admitted_bot_write_has_ended() {
        use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
        use std::time::Duration;
        use tower::ServiceExt;
        let secret = "pause-settles-fixture";
        let (_directory, state) = state(secret).await;
        let state = Arc::new(state);
        let owner = state.wdb.create_user("pause-owner", None, "hash").await.unwrap();
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let bot = state.wdb.create_user("writing-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        let app = crate::api::routes::create_api_router(state.clone()).with_state(state.clone());
        let request = Request::post("/admin/policies/bots_paused")
            .header("authorization", format!("Bearer {}", make_token(secret, &owner.to_string(), false)))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"paused":true}"#))
            .unwrap();
        let pause = tokio::spawn(app.oneshot(request));
        tokio::time::timeout(Duration::from_secs(30), async {
            while !state.bots_paused().await { tokio::time::sleep(Duration::from_millis(5)).await }
        }).await.expect("the pause was never saved");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!pause.is_finished(), "answered while a bot write was still admitted");
        // Neither a new bot request nor a person's waits behind the pause.
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), bot_auth_user(&state, &opaque)).await.unwrap(),
            Err(AppError::Forbidden(message)) if message == BOTS_PAUSED_MESSAGE
        ));
        assert!(tokio::time::timeout(Duration::from_secs(1), ensure_human_principal(&state, owner as i64)).await.unwrap().is_ok());
        drop(admission);
        let response = tokio::time::timeout(Duration::from_secs(30), pause).await.unwrap().unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let reply: serde_json::Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(reply["inFlightSettled"], true);
        assert!(reply["config"].get("inFlightSettled").is_none(), "not stored");
    }

    #[tokio::test]
    async fn waiting_for_bot_work_gives_up_after_its_limit_and_changes_nothing() {
        use std::time::Duration;
        let (_directory, state) = state("pause-bound-fixture").await;
        let bot = state.wdb.create_user("slow-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        assert!(!state.wait_for_admitted_bot_work(Duration::from_millis(50)).await);
        drop(admission);
        assert!(state.wait_for_admitted_bot_work(Duration::from_millis(50)).await);
        assert!(state.bot_registry.rotate(bot).await.unwrap().is_some());
    }

    /// Every role and access check asks whether an account is a bot. A bot's
    /// request asks while it holds its own credential (a registry reader), so
    /// that question must never wait on the registry lock: behind a queued
    /// rotation it would wait for ever, and every later sign-in with it.
    #[tokio::test]
    async fn bot_status_reads_never_wait_behind_a_rotation_queued_on_a_held_bot_credential() {
        use wabidb::domain::{ChannelKind, MemberRole};
        let (_directory, state) = state("nested-bot-status-fixture").await;
        let state = Arc::new(state);
        let human = state.wdb.create_user("nested-human", None, "hash").await.unwrap();
        let bot = state.wdb.create_user("nested-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let outside = state.wdb.create_channel("outside", ChannelKind::Text, human, false).await.unwrap();
        let room = state.wdb.create_channel("bot-room", ChannelKind::Text, human, false).await.unwrap();
        state.wdb.add_channel_member(&room, bot, MemberRole::Member).await.unwrap();

        let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let admission = auth.admit_current(&state).await.unwrap();
        let writer_state = state.clone();
        let rotation = tokio::spawn(async move { writer_state.bot_registry.rotate(bot).await });
        // A new registry reader waits only once the rotation is queued.
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let reader = state.bot_registry.authenticate("wbt_queue_probe");
                tokio::pin!(reader);
                if futures::poll!(reader.as_mut()).is_pending() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the rotation never queued behind the held credential");

        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            assert!(state.bot_registry.is_bot(bot).await);
            assert!(!state.bot_registry.is_bot(human).await);
            assert!(!state.is_admin(bot as i64).await);
            assert!(!state.has_role(bot as i64, "Moderator").await);
            assert_eq!(state.staff_rank(bot as i64).await, Some(0));
            assert!(matches!(
                crate::channel_access::require_access(&state, bot as i64, &outside).await,
                Err(AppError::Forbidden(message)) if message == "Channel access denied"
            ));
            assert!(crate::channel_access::require_access(&state, bot as i64, &room).await.is_ok());
            assert!(matches!(
                crate::api::gallery::require_author_or_moderator(&state, &auth, &room, human, None).await,
                Err(AppError::Forbidden(message))
                    if message.contains("Only the author or a moderator of higher rank")
            ));
            // A person's sign-in is not stuck behind the bot's request either.
            assert!(ensure_human_principal(&state, human as i64).await.is_ok());
            assert!(ensure_human_principal(&state, bot as i64).await.is_err());
        })
        .await
        .expect("a bot status read waited behind the queued rotation");
        assert!(!rotation.is_finished(), "the rotation overtook the held bot credential");
        drop(admission);
        assert!(tokio::time::timeout(std::time::Duration::from_secs(30), rotation)
            .await
            .expect("the rotation never finished")
            .unwrap()
            .unwrap()
            .is_some());
        assert!(state.bot_registry.is_bot(bot).await);
    }

    /// The same rule through the real routes: a bot reads a room that needs a
    /// role, and the owner renews the bot's key between the route layer's
    /// admission and its access check. The read must answer, then the renewal.
    #[tokio::test]
    async fn a_bot_read_of_a_role_gated_room_answers_while_a_rotation_waits() {
        use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
        use std::time::Duration;
        use tower::ServiceExt;
        use wabidb::domain::{ChannelKind, MemberRole};
        let secret = "gated-bot-read-fixture";
        let (_directory, state) = state(secret).await;
        let state = Arc::new(state);
        let owner = state.wdb.create_user("gated-owner", None, "hash").await.unwrap();
        state.wdb.claim_owner(owner).await.unwrap();
        *state.owner_user_id.write().await = Some(owner as i64);
        let app = crate::api::routes::create_api_router(state.clone()).with_state(state.clone());
        for (kind, prefix, list, key) in [
            (ChannelKind::Forum, "forum", "/threads", "threads"),
            (ChannelKind::Wiki, "wiki", "/pages", "pages"),
            (ChannelKind::Gallery, "gallery", "/works", "works"),
            (ChannelKind::Incident, "incidents", "", "incidents"),
        ] {
            let room = state.wdb.create_channel(&format!("gated-{prefix}"), kind, owner, false).await.unwrap();
            let gate = Request::put(format!("/server-center/channel-gates/{room}"))
                .header("authorization", format!("Bearer {}", make_token(secret, &owner.to_string(), false)))
                .header("content-type", "application/json")
                .body(Body::from(r#"{"minRole":"member"}"#))
                .unwrap();
            assert_eq!(app.clone().oneshot(gate).await.unwrap().status(), StatusCode::OK, "{prefix} gate");
            let bot = state.wdb.create_user(&format!("gated-bot-{prefix}"), None, "dummy-bot-hash").await.unwrap();
            let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
            state.wdb.add_channel_member(&room, bot, MemberRole::Member).await.unwrap();

            // Park the read on the room's role gate, which it reads after the
            // route layer admitted it and took the bot's credential.
            let gates = state.server_center.write().await;
            let read = Request::get(format!("/{prefix}/{room}{list}"))
                .header("authorization", format!("Bot {opaque}"))
                .body(Body::empty())
                .unwrap();
            let read = tokio::spawn(app.clone().oneshot(read));
            tokio::time::timeout(Duration::from_secs(30), async {
                while !state.bot_registry.credential_write_blocked() {
                    assert!(!read.is_finished(), "the bot's {prefix} read ended before its role check");
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the bot's read never took its credential");
            let writer_state = state.clone();
            let rotation = tokio::spawn(async move { writer_state.bot_registry.rotate(bot).await });
            tokio::time::timeout(Duration::from_secs(30), async {
                loop {
                    let reader = state.bot_registry.authenticate("wbt_queue_probe");
                    tokio::pin!(reader);
                    if futures::poll!(reader.as_mut()).is_pending() {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the rotation never queued behind the held credential");
            assert!(!rotation.is_finished(), "the rotation overtook the bot's {prefix} read");
            drop(gates);

            let response = tokio::time::timeout(Duration::from_secs(30), read)
                .await
                .unwrap_or_else(|_| panic!("the bot's {prefix} read hung behind a queued rotation"))
                .unwrap()
                .unwrap();
            let status = response.status();
            let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            assert_eq!(status, StatusCode::OK, "{prefix}: {}", String::from_utf8_lossy(&body));
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body[key], serde_json::json!([]), "{prefix}: {body}");
            assert!(tokio::time::timeout(Duration::from_secs(30), rotation)
                .await
                .expect("the rotation stayed blocked after the read ended")
                .unwrap()
                .unwrap()
                .is_some());
            assert!(bot_auth_user(&state, &opaque).await.unwrap().is_none(), "the old key must be refused");
        }
    }

    /// A bot's request that is still open, with the owner's rotation of that
    /// bot's key waiting for it. The rotation holds the revocations and owner
    /// readers while it waits for the bot list.
    async fn rotation_waiting_for_an_open_bot_request(secret: &str) -> (
        tempfile::TempDir,
        Arc<AppState>,
        [i64; 2],
        CurrentAuthorizationGuard,
        tokio::task::JoinHandle<Result<Option<String>, AppError>>,
    ) {
        let (directory, state) = state(secret).await;
        let state = Arc::new(state);
        let owner = state.wdb.create_user("held-owner", None, "hash").await.unwrap();
        assert!(state.claim_ownership(owner as i64, "held-owner").await.unwrap());
        let bot = state.wdb.create_user("held-bot", None, "dummy-bot-hash").await.unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let bot_auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
        let request = bot_auth.admit_current(&state).await.unwrap();
        let owner_auth = authenticate_access_token(&state, &make_token(secret, &owner.to_string(), false))
            .await
            .unwrap();
        let rotating = state.clone();
        let rotation = tokio::spawn(async move {
            rotating
                .owner_bot_operation(owner_auth, move |state| async move { Ok(state.bot_registry.rotate(bot).await?) })
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let reader = state.bot_registry.authenticate("wbt_queue_probe");
                tokio::pin!(reader);
                if futures::poll!(reader.as_mut()).is_pending() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the rotation never queued behind the held credential");
        (directory, state, [owner as i64, bot as i64], request, rotation)
    }

    /// Every registration asks whether the server has an owner. It must not
    /// queue for the owner record to do so: the waiting rotation holds that
    /// record, the rotation waits for the bot's request, and the bot's request
    /// would then wait behind the registration to ask who the owner is.
    #[tokio::test]
    async fn a_registration_never_blocks_a_bot_request_that_a_rotation_waits_for() {
        use std::time::Duration;
        let (_directory, state, [owner, bot], request, rotation) =
            rotation_waiting_for_an_open_bot_request("registration-owner-queue").await;
        let newcomer = state.wdb.create_user("held-newcomer", None, "hash").await.unwrap() as i64;
        let registering = state.clone();
        let registration = tokio::spawn(async move { registering.claim_ownership(newcomer, "held-newcomer").await });
        tokio::time::timeout(Duration::from_secs(30), async {
            while !registration.is_finished() && state.owner_user_id.try_read().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the registration never reached the owner record");

        assert!(
            !tokio::time::timeout(Duration::from_secs(2), state.is_owner(bot))
                .await
                .expect("a bot's request waited behind a registration to ask who the owner is"),
        );
        assert!(!rotation.is_finished(), "the rotation overtook the bot's open request");
        assert!(
            !tokio::time::timeout(Duration::from_secs(30), registration)
                .await
                .expect("the registration waited for the bot's request")
                .unwrap()
                .unwrap(),
            "a later registration claimed an owned server",
        );
        drop(request);
        assert!(tokio::time::timeout(Duration::from_secs(30), rotation)
            .await
            .expect("the rotation never finished")
            .unwrap()
            .unwrap()
            .is_some());
        assert_eq!(*state.owner_user_id.read().await, Some(owner));
        assert_eq!(state.wdb.get_owner_user_id().await.unwrap(), Some(owner as u64));
    }

    /// The operator's owner reset replaces the owner record, so it waits for
    /// the rotation. It must wait where the bot's request cannot get stuck
    /// behind it, and nobody may see the new owner before it is stored.
    #[tokio::test]
    async fn an_owner_reset_never_blocks_a_bot_request_that_a_rotation_waits_for() {
        use std::time::Duration;
        for change_owner in [false, true] {
            let (_directory, state, [owner, bot], request, rotation) =
                rotation_waiting_for_an_open_bot_request("reset-owner-queue").await;
            let other = state.wdb.create_user("held-other", None, "hash").await.unwrap() as i64;
            let target = if change_owner { other } else { owner };
            let resetting = state.clone();
            let reset = tokio::spawn(async move { resetting.set_owner_durably(target, None).await });
            tokio::time::timeout(Duration::from_secs(30), async {
                while state.owner_user_id.try_read().is_ok() && state.revocations.try_read().is_ok() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the reset never queued behind the rotation");

            let seen = tokio::time::timeout(Duration::from_secs(2), async {
                (state.is_owner(bot).await, state.is_owner(owner).await, state.needs_setup().await)
            })
            .await
            .expect("a bot's request waited behind an owner reset to ask who the owner is");
            assert_eq!(seen, (false, true, false), "the owner changed before the reset was stored");
            assert_eq!(state.wdb.get_owner_user_id().await.unwrap(), Some(owner as u64));
            assert!(!rotation.is_finished(), "the rotation overtook the bot's open request");
            assert!(!reset.is_finished(), "the reset overtook the rotation");
            drop(request);
            assert!(tokio::time::timeout(Duration::from_secs(30), rotation)
                .await
                .expect("the rotation never finished")
                .unwrap()
                .unwrap()
                .is_some());
            assert!(tokio::time::timeout(Duration::from_secs(30), reset)
                .await
                .expect("the reset never finished")
                .unwrap()
                .unwrap());
            assert_eq!(*state.owner_user_id.read().await, Some(target));
            assert_eq!(state.wdb.get_owner_user_id().await.unwrap(), Some(target as u64));
        }
    }

    /// Claims that all start before the server has an owner still give one
    /// owner. The instance gate holds them back so they start together.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn owner_claims_that_start_together_give_exactly_one_owner() {
        let (_directory, state) = state("together-owner-claims").await;
        let state = Arc::new(state);
        let mut accounts = Vec::new();
        for index in 0..8 {
            accounts.push(state.wdb.create_user(&format!("claimant-{index}"), None, "hash").await.unwrap() as i64);
        }
        for round in 0..600 {
            *state.owner_user_id.write().await = None;
            let paused = state.instance_operations.quiesce().await.unwrap();
            let claims: Vec<_> = accounts
                .iter()
                .map(|&account| {
                    let state = state.clone();
                    tokio::spawn(async move { (account, state.claim_ownership(account, "claimant").await.unwrap()) })
                })
                .collect();
            tokio::time::timeout(std::time::Duration::from_secs(30), async {
                while state.instance_operations.waiting_operations() < accounts.len() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the claims never waited for the instance gate");
            drop(paused);
            let mut winners = Vec::new();
            for claim in claims {
                let (account, won) = claim.await.unwrap();
                if won {
                    winners.push(account);
                }
            }
            assert_eq!(winners.len(), 1, "round {round}: {winners:?} all became the owner");
            assert_eq!(*state.owner_user_id.read().await, Some(winners[0]));
            assert_eq!(state.wdb.get_owner_user_id().await.unwrap(), Some(winners[0] as u64));
        }
    }

    #[tokio::test]
    async fn bot_admission_rechecks_original_fingerprint_without_applying_account_floors() {
        for action in ["rotate", "disable"] {
            let (_directory, state) = state("current-bot-fixture").await;
            let uid = state
                .wdb
                .create_user("current-bot", None, "")
                .await
                .unwrap();
            let (opaque, _) = state.bot_registry.create(uid).await.unwrap();
            let auth = bot_auth_user(&state, &opaque).await.unwrap().unwrap();
            assert_eq!(auth.jti.len(), 64);
            assert_ne!(auth.jti, opaque);
            state.revoke_user(uid as i64).await.unwrap();
            state.revoke_all_tokens().await.unwrap();
            drop(auth.admit_current(&state).await.unwrap());
            match action {
                "rotate" => {
                    let next = state.bot_registry.rotate(uid).await.unwrap().unwrap();
                    let current = bot_auth_user(&state, &next).await.unwrap().unwrap();
                    drop(current.admit_current(&state).await.unwrap());
                }
                "disable" => {
                    state.bot_registry.disable(uid).await.unwrap();
                }
                _ => unreachable!(),
            }
            assert!(matches!(
                auth.admit_current(&state).await,
                Err(AppError::Unauthorized(_))
            ));
        }
    }

    #[tokio::test]
    async fn cancellation_retains_account_and_bot_admission_through_actual_durable_completion() {
        for bot in [false, true] {
            let secret = "owned-current-admission-fixture";
            let (_directory, state) = state(secret).await;
            let state = Arc::new(state);
            let uid = state
                .wdb
                .create_user("admitted-principal", None, if bot { "" } else { "hash" })
                .await
                .unwrap();
            let auth = if bot {
                let (opaque, _) = state.bot_registry.create(uid).await.unwrap();
                bot_auth_user(&state, &opaque).await.unwrap().unwrap()
            } else {
                authenticate_access_token(&state, &make_token(secret, &uid.to_string(), false))
                    .await
                    .unwrap()
            };
            let membership = state.membership_gate.clone().read_owned().await;
            let admission = auth.admit_current(&state).await.unwrap();
            let (started, ready) = tokio::sync::oneshot::channel();
            let (release, released) = tokio::sync::oneshot::channel();
            let request_state = state.clone();
            let mutation_state = state.clone();
            let request = tokio::spawn(async move {
                admission
                    .run(&request_state, async move {
                        let _membership = membership;
                        let _ = started.send(());
                        released.await.unwrap();
                        Ok(mutation_state
                            .wdb
                            .create_user("published-after-caller-cancel", None, "hash")
                            .await?)
                    })
                    .await
            });
            ready.await.unwrap();
            let baseline = if bot {
                state.bot_registry.ownership_count()
            } else {
                Arc::strong_count(&state.revocations)
            };
            let transition_state = state.clone();
            let transition = tokio::spawn(async move {
                if bot {
                    transition_state.bot_registry.rotate(uid).await.unwrap();
                } else {
                    transition_state
                        .revoke_token_with_exp(auth.jti, auth.exp)
                        .await
                        .unwrap();
                }
            });
            tokio::time::timeout(std::time::Duration::from_secs(30), async {
                loop {
                    let owners = if bot {
                        state.bot_registry.ownership_count()
                    } else {
                        Arc::strong_count(&state.revocations)
                    };
                    if owners > baseline {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(
                !transition.is_finished(),
                "credential mutation overtook admitted write"
            );
            request.abort();
            let _ = request.await;
            assert!(
                !transition.is_finished(),
                "caller cancellation released authorization"
            );
            assert!(
                if bot {
                    state.bot_registry.credential_write_blocked()
                } else {
                    state.revocations.try_write().is_err()
                },
                "owned worker lost its credential reader"
            );
            assert!(
                state.membership_gate.try_write().is_err(),
                "caller cancellation released membership before completion"
            );
            release.send(()).unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(30), transition)
                .await
                .unwrap()
                .unwrap();
            assert!(state
                .wdb
                .get_user_by_username("published-after-caller-cancel")
                .await
                .unwrap()
                .is_some());
            assert!(
                state.membership_gate.try_write().is_ok(),
                "cancelled request leaked membership guard"
            );
        }
    }

    #[tokio::test]
    async fn bot_registration_rejects_human_jwts_even_after_bot_disable() {
        let secret = "bot-principal-fixture";
        let (_directory, state) = state(secret).await;
        let bot = state
            .wdb
            .create_user("service-only", None, "historically-reset-hash")
            .await
            .unwrap();
        let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let human = make_token(secret, &bot.to_string(), false);
        assert!(authenticate_access_token(&state, &human).await.is_err());
        assert!(bot_auth_user(&state, &opaque).await.unwrap().is_some());
        state.bot_registry.disable(bot).await.unwrap();
        assert!(authenticate_access_token(&state, &human).await.is_err());
        assert!(bot_auth_user(&state, &opaque).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn deleted_guest_and_bot_principals_cannot_keep_authenticating() {
        let secret = "deleted-principal-fixture";
        let (_directory, state) = state(secret).await;
        let guest = state
            .wdb
            .create_user("temporary-guest", None, "")
            .await
            .unwrap();
        let mut claims = decode_token(&make_token(secret, &guest.to_string(), false), secret)
            .await
            .unwrap();
        claims.is_guest = true;
        let access = encode(
            &Header::default(),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();
        assert!(authenticate_access_token(&state, &access).await.is_ok());
        state.wdb.delete_user(guest).await.unwrap();
        assert!(authenticate_access_token(&state, &access).await.is_err());
        let bot = state
            .wdb
            .create_user("temporary-bot", None, "")
            .await
            .unwrap();
        let (token, _) = state.bot_registry.create(bot).await.unwrap();
        assert!(bot_auth_user(&state, &token).await.unwrap().is_some());
        state.wdb.delete_user(bot).await.unwrap();
        assert!(bot_auth_user(&state, &token).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn stepup_valid_token_passes() {
        let secret = "unit-test-secret";
        let tok = make_token(secret, "42", true);
        let (_dir, state) = state(secret).await;
        assert!(verify_stepup_token(&state, &tok, 42).await.is_ok());
    }

    #[tokio::test]
    async fn stepup_missing_claim_fails() {
        let secret = "unit-test-secret";
        // A normal bearer token must NOT satisfy step-up.
        let tok = make_token(secret, "42", false);
        let (_dir, state) = state(secret).await;
        assert!(verify_stepup_token(&state, &tok, 42).await.is_err());
    }

    #[tokio::test]
    async fn stepup_wrong_subject_fails() {
        let secret = "unit-test-secret";
        let tok = make_token(secret, "42", true);
        // Token minted for user 42 cannot authorize actions for user 7.
        let (_dir, state) = state(secret).await;
        assert!(verify_stepup_token(&state, &tok, 7).await.is_err());
    }

    #[tokio::test]
    async fn stepup_wrong_secret_fails() {
        let secret = "unit-test-secret";
        let tok = make_token(secret, "42", true);
        let (_dir, state) = state("other-secret").await;
        assert!(verify_stepup_token(&state, &tok, 42).await.is_err());
    }

    #[tokio::test]
    async fn stepup_rechecks_token_user_and_global_revocations() {
        let secret = "stepup-revocation-fixture";
        for scope in ["token", "user", "global"] {
            let (_dir, state) = state(secret).await;
            let token = make_token(secret, "42", true);
            assert!(verify_stepup_token(&state, &token, 42).await.is_ok());
            match scope {
                "token" => state
                    .revoke_token_with_exp("test-jti".into(), 9_999_999_999)
                    .await
                    .unwrap(),
                "user" => state.revoke_user(42).await.unwrap(),
                "global" => state.revoke_all_tokens().await.unwrap(),
                _ => unreachable!(),
            }
            assert!(
                verify_stepup_token(&state, &token, 42).await.is_err(),
                "accepted {scope}-revoked step-up"
            );
        }
    }

    #[tokio::test]
    async fn stepup_rejects_refresh_and_guest_credentials() {
        let secret = "stepup-kind-fixture";
        let (_dir, state) = state(secret).await;
        for (kind, guest) in [("refresh", false), ("access", true)] {
            let mut claims = decode_token(&make_token(secret, "42", true), secret)
                .await
                .unwrap();
            claims.token_type = kind.into();
            claims.is_guest = guest;
            let token = encode(
                &Header::default(),
                &claims,
                &EncodingKey::from_secret(secret.as_bytes()),
            )
            .unwrap();
            assert!(verify_stepup_token(&state, &token, 42).await.is_err());
        }
    }

    #[tokio::test]
    async fn stepup_rejects_negative_issue_time_before_revocation_unsigned_conversion() {
        let secret = "stepup-time-fixture";
        let (_dir, state) = state(secret).await;
        state.revoke_all_tokens().await.unwrap();
        let mut claims = decode_token(&make_token(secret, "42", true), secret)
            .await
            .unwrap();
        claims.iat = -1;
        let token = encode(
            &Header::default(),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();
        assert!(verify_stepup_token(&state, &token, 42).await.is_err());
    }
}
