//! AI connections over HTTP: the owner's setup, a member's Allow, the sign-in
//! an AI app performs, and the tools it then has. See `crate::ai_connections`.
//!
//! Two routers:
//! - `routes()` under `/api/ai-connections`, for people signed in to Wabi;
//! - `ai_app_routes` in `app_router.rs`, at the root, for the AI app: OAuth discovery,
//!   registration, tokens, and MCP itself at `/mcp/<connection>`.
//!
//! Allow gives access to the program that started the sign-in, not to the
//! person pressing it. The page therefore names where the browser returns to,
//! and only two kinds of return exist: a program on that person's own
//! computer, or one of the fixed `WEB_RETURNS`.

use super::{ai_list::{end, give_rights, holder, wake_up, Holder, Rights, Which}, ai_short, ai_tools, member_ai_connect::{asked_elsewhere, confirm, standing, Standing}};
use crate::{
    ai_connections::{now, AiApp, AiConnections, Approval, Connection, Reach, Session, Tokens, ACCESS_SECONDS},
    auth_extractor::{ensure_human_principal, AuthUser, STEPUP_HEADER},
    bot_policy::AuditEvent,
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::{DefaultBodyLimit, Form, Path, RawQuery, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// The address an app names while it signs in. What stands behind a `?` only says which list of tools it wants (`ai_short`).
fn names_this(resource: &str, connection: &Connection) -> bool {
    resource.split('?').next() == Some(connection.issuer().as_str())
}

/// The scope names an app asks for and is told about. They say what the sign-in
/// covers; what decides is the connection the address belongs to. The helper in
/// `helpers/wabi-project` uses the same two pairs.
fn scope(connection: &Connection) -> &'static str {
    match connection.reach {
        Reach::Project(_) => "project:read project:write",
        Reach::WholeServer | Reach::OwnAi => "rooms:read rooms:write",
    }
}
/// Web apps an invitation can be opened in. Exact addresses, no patterns.
const WEB_RETURNS: [(&str, &str); 2] = [
    ("https://claude.ai/api/mcp/auth_callback", "claude.ai"),
    ("https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt.com"),
];
pub(crate) const MAX_BODY: usize = 256 * 1024;

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/", post(create))
        .route("/server", get(list_server).post(create_server))
        .route("/limits", get(limits))
        .route("/project/{channel_id}", get(list))
        .route("/{id}/review", post(review))
        .route("/{id}/allow", post(allow))
        .route("/{id}/move", post(move_here))
        .route("/{id}/remove", post(remove))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(state)
}

pub(crate) async fn no_store(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

pub(super) fn internal(error: anyhow::Error) -> AppError {
    AppError::Internal(format!("AI connection: {error}"))
}

/// The address the owner's browser is using. HTTPS, or plain HTTP only where
/// it stays on this machine or a private network, as sign-in itself does.
pub(super) fn checked_origin(raw: &str) -> Result<String> {
    let bad = || AppError::BadRequest("Open Wabi at its own https address, then connect the AI".into());
    let url = reqwest::Url::parse(raw).map_err(|_| bad())?;
    let host = url.host_str().ok_or_else(bad)?;
    let private = host == "localhost"
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| match ip {
            std::net::IpAddr::V4(ip) => {
                ip.is_loopback() || ip.is_private() || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
            }
            std::net::IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
        });
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
        || url.path() != "/"
        || !(url.scheme() == "https" || (url.scheme() == "http" && private))
    {
        return Err(bad());
    }
    Ok(url.origin().ascii_serialization())
}

/// Where a finished sign-in goes, in words for the Allow page. `None` refuses.
/// A string rule, so no other spelling of an address can match.
fn return_place(uri: &str) -> Option<&'static str> {
    if let Some((_, site)) = WEB_RETURNS.iter().find(|(address, _)| *address == uri) {
        return Some(site);
    }
    let rest = ["http://127.0.0.1:", "http://localhost:"].iter().find_map(|start| uri.strip_prefix(start))?;
    let (port, path) = rest.split_at(rest.find('/')?);
    let port_ok = !port.starts_with('0')
        && port.len() <= 5
        && port.bytes().all(|c| c.is_ascii_digit())
        && port.parse::<u32>().is_ok_and(|n| (1024..=65535).contains(&n));
    let path_ok = path.len() <= 128
        && path[1..].split('/').all(|part| {
            !part.is_empty() && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        });
    (port_ok && path_ok).then_some("this_computer")
}

/// A web return only for its own app, so a page that says Codex cannot send
/// the approval to Claude's site.
fn place_for(app: AiApp, uri: &str) -> Option<&'static str> {
    return_place(uri).filter(|place| match *place {
        "claude.ai" => matches!(app, AiApp::Claude | AiApp::Other),
        "chatgpt.com" => matches!(app, AiApp::Chatgpt | AiApp::Other),
        _ => true,
    })
}

fn mac(state: &AppState, connection: &str, body: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(state.config.jwt_secret.as_bytes()).expect("any key length");
    mac.update(format!("wabi-ai-client\n{connection}\n{body}").as_bytes());
    mac
}

/// A client id carries its own return addresses and Wabi's seal. Registration
/// is open to anyone by design, so it must not fill memory or disk.
fn seal_client(state: &AppState, connection: &str, name: &str, uris: &[String]) -> String {
    let body = URL_SAFE_NO_PAD.encode(json!([name, uris]).to_string());
    let seal = URL_SAFE_NO_PAD.encode(mac(state, connection, &body).finalize().into_bytes());
    format!("{body}.{seal}")
}

fn open_client(state: &AppState, connection: &str, id: &str) -> Option<(String, Vec<String>)> {
    if id.len() > 4096 {
        return None;
    }
    let (body, seal) = id.split_once('.')?;
    mac(state, connection, body).verify_slice(&URL_SAFE_NO_PAD.decode(seal).ok()?).ok()?;
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).ok()?).ok()
}

// ── For people signed in to Wabi ────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRequest {
    channel_id: String,
    app: AiApp,
    /// The address in the owner's address bar.
    origin: String,
}

/// Its own route and its own request, without a room: nobody gets a connection
/// for the whole server by leaving the Project out of a request for one.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateServerRequest {
    app: AiApp,
    /// What people will call it. With one, an app can have several connections, each
    /// an AI of its own: a dispatcher apart from the others in the same app. Without
    /// one it is the app's first connection.
    #[serde(default)]
    name: Option<String>,
    origin: String,
}

pub(super) fn view(connection: &Connection) -> Value {
    json!({
        "id": connection.id,
        "app": connection.app,
        "url": connection.issuer(),
        "botUserId": connection.bot_user_id,
        "createdAt": connection.created_at,
    })
}

fn owner_only() -> AppError {
    AppError::Forbidden("Only the server owner can connect an AI".into())
}

/// "Garden club" with Codex becomes "codex-garden-club". For the whole server
/// (`None`) it is "codex", which people can type after an @.
fn bot_name(app: AiApp, project: Option<&str>, attempt: usize) -> String {
    let Some(project) = project else {
        return if attempt == 0 { app.slug().into() } else { format!("{}-{}", app.slug(), attempt + 1) };
    };
    let mut slug = String::new();
    for c in project.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.truncate(20);
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "project" } else { slug };
    if attempt == 0 { format!("{}-{slug}", app.slug()) } else { format!("{}-{slug}-{}", app.slug(), attempt + 1) }
}

/// Make the connection for one app in one Project, or return the one it has.
async fn create(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(request): Json<CreateRequest>) -> Result<Json<Value>> {
    make(state, auth, headers, request.app, None, Reach::Project(request.channel_id), &request.origin).await
}

/// Make the connection for one app and the whole server, or return the one it
/// has. A new one reaches no room: the owner lets its bot into each room with
/// `POST /api/bot/channel-access`, like any bot.
async fn create_server(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(request): Json<CreateServerRequest>) -> Result<Json<Value>> {
    let name = request.name.map(|name| super::user::account_username(name.trim().trim_start_matches('@'))).transpose().map_err(AppError::BadRequest)?;
    make(state, auth, headers, request.app, name, Reach::WholeServer, &request.origin).await
}

/// The Project a connection is asked for, or `None` for the whole server.
async fn project_for(state: &AppState, reach: &Reach) -> Result<Option<wabidb::domain::Channel>> {
    let Reach::Project(id) = reach else { return Ok(None) };
    let channel = state.wdb.get_channel(id).await?.ok_or_else(|| AppError::NotFound("Project not found".into()))?;
    if !matches!(channel.channel_kind, ChannelKind::Planning | ChannelKind::Lore) {
        return Err(AppError::BadRequest("Connect an AI from a Project".into()));
    }
    super::bots::refuse_human_space(state, &channel).await?;
    Ok(Some(channel))
}

/// What was done for a connection that was asked for.
enum Made {
    /// It was there already.
    Before,
    /// Its AI has another address now.
    Moved,
    New,
}

/// The owner's own typed password, and the address they use, both checked.
async fn owners(state: &AppState, auth: &AuthUser, headers: &HeaderMap, origin: &str) -> Result<(String, String)> {
    if auth.is_bot || auth.is_guest || !state.is_owner(auth.user_id).await {
        return Err(owner_only());
    }
    let origin = checked_origin(origin)?;
    let stepup = headers.get(STEPUP_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned)
        .ok_or_else(|| AppError::Unauthorized("Step-up authentication required: present an X-Stepup-Token from POST /api/auth/stepup".into()))?;
    Ok((origin, stepup))
}

/// The server has another address now. The AI stays who it is, with its name, its rooms and
/// what it was picked for. What was signed in at the old address ends: an address that is
/// given up can be somebody else's one day, and an AI app would go on sending its sign-in there.
async fn move_to(state: &AppState, old: &Connection, origin: String, actor: i64) -> Result<Connection> {
    let moved = Connection { id: AiConnections::new_id(), origin, created_by: actor, created_at: now(), ..old.clone() };
    if !state.ai_connections.replace(&old.id, moved.clone()).await.map_err(internal)? {
        return Err(not_connected());
    }
    Ok(moved)
}

fn not_connected() -> AppError {
    AppError::NotFound("This AI is not connected any more. Connect it again".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveRequest {
    /// The address in the owner's address bar.
    origin: String,
}

/// Give a connection for a Project or the whole server the address the owner uses now.
/// A member's own AI gets a new one from its keeper (`member_ai_connect.rs`).
async fn move_here(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Path(id): Path<String>, Json(request): Json<MoveRequest>) -> Result<Json<Value>> {
    let (origin, stepup) = owners(&state, &auth, &headers, &request.origin).await?;
    let actor = auth.user_id;
    // As ending an AI, so that the two cannot pass each other.
    let membership = state.membership_gate.clone().write_owned().await;
    let (connection, made) = state.owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
        let _membership = membership;
        let old = live_connection(&state, &id).await?.filter(|old| old.reach != Reach::OwnAi).ok_or_else(not_connected)?;
        if old.origin == origin {
            return Ok((old, Made::Before));
        }
        Ok((move_to(&state, &old, origin, actor).await?, Made::Moved))
    }).await?;
    if matches!(made, Made::Moved) {
        state.bot_policy.record(about(&connection, "ai_connected", actor)).await;
    }
    Ok(Json(view(&connection)))
}

/// Making a connection needs the owner's password step-up (question 11): it
/// creates a bot, and for a Project lets it in. Nobody is given the bot's key.
async fn make(state: Arc<AppState>, auth: AuthUser, headers: HeaderMap, app: AiApp, wanted: Option<String>, reach: Reach, origin: &str) -> Result<Json<Value>> {
    let (origin, stepup) = owners(&state, &auth, &headers, origin).await?;
    let dummy = bcrypt::hash(uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
    let actor = auth.user_id;
    // The lock order of bot creation and of a room grant: names, then
    // membership, then the owner's credentials. Holding both also makes two
    // clicks at once give one connection.
    let grants = super::invites::GRANTS.lock().await;
    let membership = state.membership_gate.clone().write_owned().await;
    let connection = state
        .owner_bot_operation_stepped_up(auth, stepup, move |state| async move {
            let _membership = membership;
            let project = project_for(&state, &reach).await?;
            let mut same_app: Vec<_> = state.ai_connections.reaching(&reach).await.into_iter().map(|(old, _)| old).filter(|old| old.app == app).collect();
            if let Some(name) = &wanted {
                // Only the one people call by this name. The app's others stay as they are.
                for old in same_app.drain(..) {
                    if !bot_works(&state, &old).await? || !bot_username(&state, &old).await?.eq_ignore_ascii_case(name) {
                        continue;
                    }
                    if old.origin == origin {
                        return Ok((old, Made::Before));
                    }
                    // Typing its name does not say that everybody may be signed out at the other address.
                    return Err(AppError::Conflict(format!("{name} is connected at {}. To bring it here, open its settings in the table of AIs", old.origin)));
                }
            } else if reach == Reach::WholeServer {
                // Never start again with a named one because the first does not work.
                same_app.truncate(1);
            }
            for old in same_app {
                let in_place = match &old.reach {
                    Reach::Project(channel) => crate::channel_access::is_member(&state, old.bot_user_id as i64, channel).await?,
                    Reach::WholeServer | Reach::OwnAi => true,
                };
                if bot_works(&state, &old).await? && in_place {
                    if old.origin == origin {
                        return Ok((old, Made::Before));
                    }
                    return Ok((move_to(&state, &old, origin, actor).await?, Made::Moved));
                }
                // Its bot was disabled or taken out: start again.
                state.bot_registry.disable(old.bot_user_id).await?;
                state.ai_connections.remove(&old.id).await.map_err(internal)?;
            }
            state.member_ais.refresh();
            let users = state.wdb.list_users().await?;
            let project_name = project.as_ref().map(|channel| channel.name.as_str());
            // The name of an AI that was disconnected is not taken: that one comes back.
            let (name, gone) = match wanted {
                Some(name) => match holder(&state, &users, &name).await {
                    Holder::Somebody => return Err(AppError::Conflict("Somebody here has this name already. Please choose another".into())),
                    Holder::Gone(bot) => (name, Some(bot)),
                    Holder::Nobody => (name, None),
                },
                None => {
                    let mut found = None;
                    for attempt in 0..50 {
                        let name = bot_name(app, project_name, attempt);
                        found = match holder(&state, &users, &name).await {
                            Holder::Somebody => continue,
                            Holder::Gone(bot) => Some((name, Some(bot))),
                            Holder::Nobody => Some((name, None)),
                        };
                        break;
                    }
                    found.ok_or_else(|| AppError::Conflict("Too many AIs with this name".into()))?
                }
            };
            state.sync_name_rule().await;
            let (bot_user_id, bot_key) = match gone {
                Some(bot) => (bot, wake_up(&state, bot, &name).await?),
                None => {
                    let bot = state.wdb.create_user(&name, Some(&name.to_lowercase()), &dummy).await?;
                    // The key itself is dropped here. Only its fingerprint is used.
                    state.member_ais.forget_reused(bot);
                    (bot, super::bots::first_key(&state, bot).await?.1.token_hash)
                }
            };
            let connection = Connection {
                id: AiConnections::new_id(),
                app,
                reach,
                bot_user_id,
                bot_key,
                origin,
                created_by: actor,
                created_at: now(),
            };
            let made = async {
                if let Some(channel) = &project {
                    give_rights(&state, actor, bot_user_id, channel, Rights::Answer).await?;
                }
                state.ai_connections.insert(connection.clone()).await.map_err(internal)
            }.await;
            if let Err(error) = made {
                let _ = state.bot_registry.disable(bot_user_id).await;
                return Err(error);
            }
            Ok((connection, Made::New))
        })
        .await;
    drop(grants);
    let (connection, made) = connection?;
    // The locks are gone: the log may be busy.
    match made {
        Made::Before => {}
        Made::Moved => state.bot_policy.record(about(&connection, "ai_connected", actor)).await,
        Made::New => {
            state.bot_policy.record(AuditEvent::new(connection.bot_user_id, "created").actor(actor)).await;
            if let Reach::Project(channel) = &connection.reach {
                state.bot_policy.record(AuditEvent::new(connection.bot_user_id, "channel_granted").channel(channel).actor(actor)).await;
            }
            crate::socketio::announce_account(&state, connection.bot_user_id as i64).await;
        }
    }
    Ok(Json(view(&connection)))
}

/// An audit entry about a connection, naming its Project if it is for one.
fn about(connection: &Connection, event: &'static str, actor: i64) -> AuditEvent {
    let entry = AuditEvent::new(connection.bot_user_id, event).actor(actor);
    match &connection.reach {
        Reach::Project(channel) => entry.channel(channel),
        Reach::WholeServer | Reach::OwnAi => entry,
    }
}

/// Who is signed in with one connection, by the names people see.
async fn people(state: &AppState, sessions: impl Iterator<Item = &Session>) -> Result<Vec<Value>> {
    let mut people = vec![];
    for session in sessions {
        let name = state.wdb.get_user(session.user_id as u64).await?.map(|u| u.username).unwrap_or_default();
        people.push(json!({ "name": name, "app": session.client, "since": session.approved_at }));
    }
    Ok(people)
}

/// The connections for the whole server, for the owner only: the owner decides
/// whom to send an invitation. Their rooms are at `GET /api/bot/channel-access`.
async fn list_server(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest || !state.is_owner(auth.user_id).await {
        return Err(owner_only());
    }
    let mut out = vec![];
    for (connection, sessions) in state.ai_connections.reaching(&Reach::WholeServer).await {
        if !bot_works(&state, &connection).await? {
            continue;
        }
        let mut row = view(&connection);
        row["botName"] = json!(bot_username(&state, &connection).await?);
        row["people"] = json!(people(&state, sessions.iter()).await?);
        out.push(row);
    }
    Ok(Json(json!({ "connections": out })))
}

/// How much of their own AI subscriptions is left, for whoever asks: nobody sees another's.
async fn limits(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest {
        return Err(AppError::Forbidden("Limits are for members".into()));
    }
    Ok(Json(state.ai_dispatch.limits(auth.user_id, now())))
}

async fn bot_username(state: &AppState, connection: &Connection) -> Result<String> {
    Ok(state.wdb.get_user(connection.bot_user_id).await?.map(|user| user.username).unwrap_or_default())
}

/// The connections of one Project, for its members: an invitation holds no
/// secret. Who is signed in is shown to the owner, and to each member for
/// themselves.
async fn list(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest {
        return Err(AppError::Forbidden("AI connections are for members".into()));
    }
    let project = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?.name;
    let owner = state.is_owner(auth.user_id).await;
    let mut out = vec![];
    for (connection, sessions) in state.ai_connections.reaching(&Reach::Project(channel_id)).await {
        if !bot_works(&state, &connection).await? {
            continue;
        }
        let mut row = view(&connection);
        row["people"] = json!(people(&state, sessions.iter().filter(|s| owner || s.user_id == auth.user_id)).await?);
        out.push(row);
    }
    Ok(Json(json!({ "connections": out, "canManage": owner, "project": project })))
}

async fn remove(State(state): State<Arc<AppState>>, auth: AuthUser, Path(id): Path<String>) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest || !state.is_owner(auth.user_id).await {
        return Err(owner_only());
    }
    end(&state, auth, Which::Connection(id)).await?;
    Ok(Json(json!({ "removed": true })))
}

/// What the AI app put in the address of the Allow page.
#[derive(Deserialize)]
struct SignIn {
    client_id: String,
    redirect_uri: String,
    #[serde(default)]
    response_type: String,
    #[serde(default)]
    code_challenge: String,
    #[serde(default)]
    code_challenge_method: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    resource: Option<String>,
}

struct Checked {
    connection: Connection,
    client: String,
    place: &'static str,
    /// The Project's name, or `None` for the whole server.
    project: Option<String>,
}

/// Every rule for one sign-in. The page asks before it shows anything, and
/// Allow asks again.
async fn check(state: &AppState, auth: &AuthUser, id: &str, request: &SignIn) -> Result<Checked> {
    if auth.is_bot || auth.is_guest {
        return Err(AppError::Forbidden("Sign in with your member account to connect an AI".into()));
    }
    let gone = || AppError::NotFound("This AI connection was removed. Ask for a new invitation".into());
    let connection = live_connection(state, id).await?.ok_or_else(gone)?;
    if connection.reach == Reach::OwnAi {
        match standing(state, connection.bot_user_id, auth.user_id).await? {
            Standing::Works => {}
            Standing::Stopped(why) => return Err(AppError::Conflict(why)),
            Standing::NotTheirs => return Err(gone()),
        }
    }
    let stale = || AppError::BadRequest("This sign-in is not complete. Start it again in your AI app".into());
    let (client, uris) = open_client(state, id, &request.client_id).ok_or_else(stale)?;
    let place = place_for(connection.app, &request.redirect_uri).ok_or_else(stale)?;
    let challenge_ok = request.code_challenge.len() == 43
        && request.code_challenge.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    if !uris.contains(&request.redirect_uri)
        || request.response_type != "code"
        || request.code_challenge_method != "S256"
        || !challenge_ok
        || request.state.len() > 2048
        || request.resource.as_ref().is_some_and(|resource| !names_this(resource, &connection))
    {
        return Err(stale());
    }
    let project = match &connection.reach {
        Reach::Project(id) => {
            let channel = crate::channel_access::require_access(state, auth.user_id, id).await
                .map_err(|_| AppError::Forbidden("You are not in this Project. Ask to be added, then try again".into()))?;
            // Allow would promise reading and writing that the bot does not have here.
            super::bots::refuse_human_space(state, &channel).await?;
            Some(channel.name)
        }
        // Any member may: the AI gets no room they cannot open themselves.
        Reach::WholeServer | Reach::OwnAi => None,
    };
    Ok(Checked { connection, client, place, project })
}

fn back(request: &SignIn, issuer: &str, answer: (&str, &str)) -> String {
    let mut url = reqwest::Url::parse(&request.redirect_uri).expect("checked return address");
    url.query_pairs_mut().append_pair(answer.0, answer.1).append_pair("iss", issuer);
    if !request.state.is_empty() {
        url.query_pairs_mut().append_pair("state", &request.state);
    }
    url.into()
}

async fn review(State(state): State<Arc<AppState>>, auth: AuthUser, Path(id): Path<String>, Json(request): Json<SignIn>) -> Result<Json<Value>> {
    state.member_ais.refresh();
    let checked = check(&state, &auth, &id, &request).await?;
    // What the AI would reach with this member today, by name: rooms they can
    // open. Not asked in `allow`, which already holds the member's credential.
    let rooms = match checked.connection.reach {
        Reach::Project(_) => Value::Null,
        Reach::WholeServer | Reach::OwnAi => super::bots::rooms_shared_by(&state, checked.connection.bot_user_id as i64, auth.user_id).await?
            .into_iter().map(|room| room["name"].clone()).collect(),
    };
    Ok(Json(json!({
        "project": checked.project,
        "wholeServer": checked.connection.reach == Reach::WholeServer,
        // For one's own AI Allow also needs `X-Stepup-Token`.
        "ownAi": checked.connection.reach == Reach::OwnAi,
        // Whether its keeper let more than themselves and their own AIs call it.
        "openToOthers": checked.connection.reach == Reach::OwnAi
            && matches!(state.member_ais.of(checked.connection.bot_user_id), Ok(Some(ai)) if ai.wake.people || ai.wake.other_members_ais),
        "rooms": rooms,
        "botName": bot_username(&state, &checked.connection).await?,
        "app": checked.connection.app,
        "place": checked.place,
        "returnAddress": request.redirect_uri,
        "account": auth.username,
        "refuseUrl": back(&request, &checked.connection.issuer(), ("error", "access_denied")),
    })))
}

async fn allow(State(state): State<Arc<AppState>>, auth: AuthUser, Path(id): Path<String>, headers: HeaderMap, Json(request): Json<SignIn>) -> Result<Json<Value>> {
    state.member_ais.refresh();
    // The sign-in was checked before the body arrived. Check it again and hold it
    // until the approval has its time, or a sign-out in between would look older
    // than the approval and leave it alive.
    let credential = auth.admit_current(&state).await?;
    let checked = check(&state, &auth, &id, &request).await?;
    if checked.connection.reach == Reach::OwnAi {
        confirm(&state, &credential, auth.user_id, &headers).await?;
    }
    let code = state.ai_connections.approve(Approval {
        connection_id: id,
        user_id: auth.user_id,
        client: checked.client,
        redirect_uri: request.redirect_uri.clone(),
        challenge: request.code_challenge.clone(),
        // Not before a sign-out whose time lies ahead of the clock, as after a restore:
        // the approval would count as ended by it.
        approved_at: now().max(i64::try_from(credential.sign_out_cutoff(auth.user_id)).unwrap_or(i64::MAX)),
    }).map_err(|_| AppError::TooManyRequests("Too many sign-ins are waiting. Try again in a minute".into()))?;
    // The log may be busy, and a sign-out waits for the credential.
    drop(credential);
    state.bot_policy.record_repeatable(about(&checked.connection, "ai_allowed", auth.user_id)).await;
    Ok(Json(json!({ "returnUrl": back(&request, &checked.connection.issuer(), ("code", &code)) })))
}

// ── For the AI app ──────────────────────────────────────────────────────────

/// The bot exists, is enabled and still has the key the connection began with.
pub(super) async fn bot_works(state: &AppState, connection: &Connection) -> Result<bool> {
    Ok(state.bot_registry.admit_fingerprint(connection.bot_user_id, &connection.bot_key).await.is_some())
}

async fn live_connection(state: &AppState, id: &str) -> Result<Option<Connection>> {
    match state.ai_connections.connection(id).await {
        Some(connection) if bot_works(state, &connection).await? => Ok(Some(connection)),
        _ => Ok(None),
    }
}

/// `live_connection` for the AI app.
async fn served_connection(state: &AppState, id: &str, headers: &HeaderMap) -> Result<Option<Connection>> {
    Ok(live_connection(state, id).await?.filter(|connection| !asked_elsewhere(connection, headers)))
}

/// The person an AI works for in one call, and where and when they pressed Allow.
#[derive(Clone, Copy)]
pub(super) struct Member {
    pub(super) id: i64,
    /// `ai_connections::short_of` the connection.
    connection: u64,
    approved_at: i64,
    /// The AI account, when it is their own.
    pub(super) keeps: Option<u64>,
}

impl Member {
    pub(super) fn of(connection: &Connection, session: &Session) -> Self {
        let keeps = (connection.reach == Reach::OwnAi).then_some(connection.bot_user_id);
        Self { id: session.user_id, connection: crate::ai_connections::short_of(&connection.id), approved_at: session.approved_at, keeps }
    }

    pub(super) async fn is_allowed(&self, state: &AppState) -> bool {
        !state.is_token_revoked("ai-session", self.id, self.approved_at).await && self.stands(state).await
    }

    /// `require_allowed` by somebody who holds a lock that others wait for while they
    /// hold a sign-in. `None`: somebody is signing out everywhere at this moment, so whether
    /// it is this member would have to be waited for. All else was asked, and is in order.
    pub(super) async fn try_require_allowed(&self, state: &AppState) -> Option<Result<()>> {
        let ended = || Some(Err(sign_in_ended()));
        if !self.is_signed_in(state) || !self.stands(state).await {
            return ended();
        }
        if state.revocations.try_read().ok()?.is_revoked("ai-session", self.id, self.approved_at) {
            return ended();
        }
        Some(Ok(()))
    }

    /// Its app did not sign out, and the connection is still there.
    fn is_signed_in(&self, state: &AppState) -> bool {
        state.ai_connections.is_signed_in(self.connection, self.id, self.approved_at)
    }

    /// Everything but the sign-in.
    async fn stands(&self, state: &AppState) -> bool {
        ensure_human_principal(state, self.id).await.is_ok()
            && match state.get_blacklist().await {
                Some(list) => list.is_user_banned(self.id).await.is_none(),
                None => false,
            }
            // A pause is no reason to end the sign-in: the tools say so instead.
            && match self.keeps {
                Some(bot) => matches!(standing(state, bot, self.id).await, Ok(Standing::Works | Standing::Stopped(_))),
                None => true,
            }
    }

    /// Asked once more after a call has waited for the membership gate: a ban,
    /// or signing out everywhere, may have come meanwhile, or the AI has another
    /// address now. Not to be called while a bot credential is held: a sign-out
    /// takes the revocations first.
    pub(super) async fn require_allowed(&self, state: &AppState) -> Result<()> {
        if self.is_signed_in(state) && self.is_allowed(state).await { Ok(()) } else { Err(sign_in_ended()) }
    }
}

fn sign_in_ended() -> AppError {
    AppError::Unauthorized("This sign-in has ended".into())
}

/// A session reaches no further than the member who allowed it does now. For the
/// whole server the rooms are asked at each tool call instead (`ai_tools`).
async fn member_still_allowed(state: &AppState, connection: &Connection, session: &Session) -> bool {
    Member::of(connection, session).is_allowed(state).await
        && match &connection.reach {
            Reach::Project(channel) => crate::channel_access::require_access(state, session.user_id, channel).await.is_ok(),
            Reach::WholeServer | Reach::OwnAi => true,
        }
}

/// The answer to an app that asks for tokens while its AI is paused. Not
/// `invalid_grant`: the app would throw its sign-in away.
async fn stopped_reply(state: &AppState, connection: &Connection, session: &Session) -> Result<Option<Response>> {
    if connection.reach != Reach::OwnAi {
        return Ok(None);
    }
    Ok(match standing(state, connection.bot_user_id, session.user_id).await? {
        Standing::Stopped(why) => Some(oauth_error(StatusCode::SERVICE_UNAVAILABLE, "temporarily_unavailable", &why)),
        _ => None,
    })
}

/// The answer to an app whose member is only kept out while the server misses a settings
/// file. Its sign-in is not over: told so, the app would throw it away and the member would
/// have to allow it again.
async fn come_again(state: &AppState, session: &Session) -> Option<Response> {
    let waits = state.get_blacklist().await.is_some_and(|list| list.only_the_owner_gets_in());
    (waits && !state.is_token_revoked("ai-session", session.user_id, session.approved_at).await)
        .then(|| oauth_error(StatusCode::SERVICE_UNAVAILABLE, "temporarily_unavailable", crate::blacklist::LIST_UNKNOWN))
}

fn oauth_error(status: StatusCode, error: &str, words: &str) -> Response {
    (status, Json(json!({ "error": error, "error_description": words }))).into_response()
}

fn gone() -> Response {
    oauth_error(StatusCode::NOT_FOUND, "not_found", "This AI connection does not exist")
}

pub(crate) async fn resource_metadata(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap) -> Result<Response> {
    let Some(connection) = served_connection(&state, &id, &headers).await? else { return Ok(gone()) };
    let issuer = connection.issuer();
    Ok(Json(json!({
        "resource": issuer,
        "authorization_servers": [issuer],
        "scopes_supported": scope(&connection).split(' ').collect::<Vec<_>>(),
        "bearer_methods_supported": ["header"],
        "resource_name": "Wabi",
    })).into_response())
}

pub(crate) async fn server_metadata(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap) -> Result<Response> {
    let Some(connection) = served_connection(&state, &id, &headers).await? else { return Ok(gone()) };
    let issuer = connection.issuer();
    Ok(Json(json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{}/connect-ai/{id}", connection.origin),
        "token_endpoint": format!("{issuer}/token"),
        "registration_endpoint": format!("{issuer}/register"),
        "revocation_endpoint": format!("{issuer}/revoke"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": scope(&connection).split(' ').collect::<Vec<_>>(),
        "authorization_response_iss_parameter_supported": true,
    })).into_response())
}

pub(crate) async fn register(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap, Json(request): Json<Value>) -> Result<Response> {
    let Some(connection) = served_connection(&state, &id, &headers).await? else { return Ok(gone()) };
    let uris: Vec<String> = request["redirect_uris"].as_array().into_iter().flatten()
        .filter_map(|v| v.as_str().map(str::to_owned)).collect();
    let all_known = request["redirect_uris"].as_array().is_some_and(|given| given.len() == uris.len());
    if uris.is_empty() || uris.len() > 8 || !all_known || uris.iter().any(|uri| place_for(connection.app, uri).is_none()) {
        return Ok(oauth_error(StatusCode::BAD_REQUEST, "invalid_redirect_uri",
            "This connection is for another AI app. Use an invitation made for yours"));
    }
    if request.get("token_endpoint_auth_method").is_some_and(|v| v != "none") {
        return Ok(oauth_error(StatusCode::BAD_REQUEST, "invalid_client_metadata", "Use a public client with PKCE"));
    }
    let name: String = request["client_name"].as_str().unwrap_or("AI app").chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ').take(60).collect();
    let client = seal_client(&state, &id, name.trim(), &uris);
    Ok((StatusCode::CREATED, Json(json!({
        "client_id": client,
        "client_id_issued_at": now(),
        "client_name": name.trim(),
        "redirect_uris": uris,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "scope": scope(&connection),
    }))).into_response())
}

fn token_reply(connection: &Connection, tokens: Tokens) -> Response {
    Json(json!({
        "access_token": tokens.access,
        "refresh_token": tokens.refresh,
        "token_type": "Bearer",
        "expires_in": ACCESS_SECONDS,
        "scope": scope(connection),
    })).into_response()
}

pub(crate) async fn token(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap, Form(form): Form<HashMap<String, String>>) -> Result<Response> {
    state.member_ais.refresh();
    let Some(connection) = served_connection(&state, &id, &headers).await? else { return Ok(gone()) };
    let field = |name: &str| form.get(name).map(String::as_str).unwrap_or("");
    let refused = || oauth_error(StatusCode::BAD_REQUEST, "invalid_grant", "Sign in again");
    if form.get("resource").is_some_and(|resource| !names_this(resource, &connection)) {
        return Ok(oauth_error(StatusCode::BAD_REQUEST, "invalid_target", "Wrong connection"));
    }
    match field("grant_type") {
        "authorization_code" => {
            let Some(approval) = state.ai_connections.take(field("code")) else { return Ok(refused()) };
            let verifier = field("code_verifier");
            let proof = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
            let same_client = open_client(&state, &id, field("client_id"))
                .is_some_and(|(_, uris)| uris.contains(&approval.redirect_uri));
            if approval.connection_id != id || !same_client
                || approval.redirect_uri != field("redirect_uri")
                || !(43..=128).contains(&verifier.len())
                || approval.challenge != proof
            {
                return Ok(refused());
            }
            let probe = Session {
                connection_id: id.clone(), user_id: approval.user_id, client: String::new(), approved_at: approval.approved_at,
                access_hash: String::new(), access_expires: 0, refresh_hash: String::new(), refresh_expires: 0,
            };
            if !member_still_allowed(&state, &connection, &probe).await {
                return Ok(refused());
            }
            if let Some(reply) = stopped_reply(&state, &connection, &probe).await? {
                return Ok(reply);
            }
            match state.ai_connections.open(approval).await {
                Ok(tokens) => Ok(token_reply(&connection, tokens)),
                // Ended in this very moment.
                Err(_) if state.ai_connections.connection(&id).await.is_none() => Ok(refused()),
                Err(error) => Err(internal(error)),
            }
        }
        "refresh_token" => {
            let old = field("refresh_token");
            // A used one may end the sign-in it came from; the answer is the same.
            let used = || async {
                if let Some(member) = state.ai_connections.refuse_used(&id, old).await.map_err(internal)? {
                    tracing::warn!(member, bot = connection.bot_user_id, "an AI app's sign-in was ended: a refresh token that was already used came again");
                }
                Ok(refused())
            };
            let Some(session) = state.ai_connections.by_refresh(&id, old).await else { return used().await };
            if !member_still_allowed(&state, &connection, &session).await {
                return Ok(come_again(&state, &session).await.unwrap_or_else(refused));
            }
            if let Some(reply) = stopped_reply(&state, &connection, &session).await? {
                return Ok(reply);
            }
            Ok(match state.ai_connections.renew(&id, old).await.map_err(internal)? {
                Some(tokens) => token_reply(&connection, tokens),
                None => return used().await,
            })
        }
        _ => Ok(oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type", "Use authorization_code or refresh_token")),
    }
}

pub(crate) async fn revoke(State(state): State<Arc<AppState>>, Path(id): Path<String>, Form(form): Form<HashMap<String, String>>) -> Result<Response> {
    if let Some(token) = form.get("token") {
        state.ai_connections.close(&id, token).await.map_err(internal)?;
    }
    Ok(Json(json!({})).into_response())
}

pub(crate) async fn mcp(State(state): State<Arc<AppState>>, Path(id): Path<String>, RawQuery(query): RawQuery, headers: HeaderMap, body: axum::body::Bytes) -> Result<Response> {
    state.member_ais.refresh();
    let Some(connection) = served_connection(&state, &id, &headers).await? else { return Ok(gone()) };
    let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    let session = match token {
        Some(token) => state.ai_connections.by_access(&id, token).await,
        None => None,
    };
    let member = match &session {
        Some(session) if member_still_allowed(&state, &connection, session).await => Some(Member::of(&connection, session)),
        _ => None,
    };
    let Some(member) = member else {
        if let Some(session) = &session {
            if let Some(reply) = come_again(&state, session).await { return Ok(reply); }
        }
        let mut response = oauth_error(StatusCode::UNAUTHORIZED, "invalid_token", "Sign in to Wabi");
        let challenge = format!("Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp/{id}\", scope=\"{}\"", connection.origin, scope(&connection));
        response.headers_mut().insert(header::WWW_AUTHENTICATE, challenge.parse().map_err(|_| AppError::Internal("invalid connection address".into()))?);
        return Ok(response);
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return Ok(oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "Send one JSON-RPC message"));
    };
    // Counted before a tool asks about the pause: a pause either refuses the
    // tool or waits for this answer.
    let _running = state.bot_requests.enter();
    if member.keeps.is_none() || matches!(standing(&state, connection.bot_user_id, member.id).await?, Standing::Works) {
        state.member_ai_use.note(connection.bot_user_id, &connection.bot_key);
    }
    // The tools act as the connection's bot, never as the member.
    let bot = AuthUser {
        user_id: connection.bot_user_id as i64,
        // Shown beside what it writes in chat.
        username: bot_username(&state, &connection).await?,
        is_guest: false,
        jti: connection.bot_key.clone(),
        exp: i64::MAX,
        iat: 0,
        is_bot: true,
    };
    let short = ai_short::wanted(query.as_deref(), &connection);
    Ok(match ai_tools::answer(state, bot, member, &connection, message, short).await {
        Some(reply) => Json(reply).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_computer_and_two_named_sites_can_receive_a_sign_in() {
        for (uri, place) in [
            ("http://127.0.0.1:36085/callback", "this_computer"),
            ("http://localhost:54545/callback", "this_computer"),
            ("http://127.0.0.1:1455/auth/callback", "this_computer"),
            ("https://claude.ai/api/mcp/auth_callback", "claude.ai"),
            ("https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt.com"),
        ] {
            assert_eq!(return_place(uri), Some(place), "{uri}");
        }
        for uri in [
            "", "https://evil.example/callback", "http://127.0.0.1/callback", "http://127.0.0.1:80/callback",
            "http://127.0.0.1:036085/callback", "http://127.0.0.1:99999/callback", "http://127.0.0.1:36085",
            "http://127.0.0.1:36085/", "http://127.0.0.1:36085/a?b=c", "http://127.0.0.1:36085/a#b",
            "http://127.0.0.1:36085/../a", "http://127.0.0.1:36085@evil.example/callback",
            "http://127.0.0.1.evil.example:36085/callback", "http://localhost.evil.example:36085/callback",
            "https://127.0.0.1:36085/callback", "HTTP://127.0.0.1:36085/callback", "http://0.0.0.0:36085/callback",
            "https://claude.ai/api/mcp/auth_callback/", "https://claude.ai.evil.example/api/mcp/auth_callback",
            "javascript:alert(1)",
        ] {
            assert_eq!(return_place(uri), None, "{uri}");
        }
    }

    #[test]
    fn a_web_return_belongs_to_its_own_app() {
        let (claude, chatgpt) = (WEB_RETURNS[0].0, WEB_RETURNS[1].0);
        for (app, uri, allowed) in [
            (AiApp::Claude, claude, true), (AiApp::Chatgpt, chatgpt, true), (AiApp::Other, claude, true),
            (AiApp::Other, chatgpt, true), (AiApp::Codex, claude, false), (AiApp::Codex, chatgpt, false),
            (AiApp::Claude, chatgpt, false), (AiApp::Chatgpt, claude, false),
            (AiApp::Codex, "http://127.0.0.1:36085/callback", true), (AiApp::Claude, "http://localhost:36085/callback", true),
        ] {
            assert_eq!(place_for(app, uri).is_some(), allowed, "{} {uri}", app.slug());
        }
    }

    #[test]
    fn origins_are_https_or_private() {
        for good in ["https://wabi.example", "http://localhost:3001", "http://192.168.1.4:3001", "http://100.80.1.2:3001"] {
            assert_eq!(checked_origin(good).unwrap(), good);
        }
        for bad in ["http://wabi.example", "https://a@wabi.example", "https://wabi.example/x", "https://wabi.example?x", "ftp://wabi.example", "", "http://8.8.8.8"] {
            assert!(checked_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_bot_is_named_after_its_project() {
        assert_eq!(bot_name(AiApp::Codex, Some("Garden club!"), 0), "codex-garden-club");
        assert_eq!(bot_name(AiApp::Claude, Some("Garden club"), 1), "claude-garden-club-2");
        assert_eq!(bot_name(AiApp::Other, Some("สวน"), 0), "ai-project");
        assert_eq!(bot_name(AiApp::Codex, None, 0), "codex");
        assert_eq!(bot_name(AiApp::Other, None, 1), "ai-2");
    }
}
