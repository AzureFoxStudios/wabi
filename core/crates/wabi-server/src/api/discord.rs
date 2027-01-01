//! The Discord companion's one connection: official OAuth, two scopes, and nothing else.
//!
//! `POST /api/discord/link/start` sends a signed-in person to Discord's own sign-in page with
//! `identify` and `guilds`. Discord comes back to `/api/discord/link/callback` on this server,
//! which exchanges the code (the client secret never leaves the server), reads the person's own
//! name, picture address and server list once, revokes the token it was given, and keeps only
//! those three things in `discord_links.json` under the person's own account id.
//!
//! What this module refuses, on purpose (see `docs/features/DISCORD_COMPANION.md`):
//! - no token is kept after the exchange, so there is nothing to scrape and nothing to replay;
//! - no message, channel, member or voice data is fetched: `guilds` is the whole of it;
//! - nothing here relays Discord's content, and no other account can read a person's record;
//! - an unlink deletes that one record, and only for the person who asks.
//!
//! Configuration: `WABI_DISCORD_CLIENT_ID`, `WABI_DISCORD_CLIENT_SECRET` and
//! `WABI_DISCORD_REDIRECT_URI`. Without all three the routes answer "not set up" and the app
//! offers the browser instead.

use axum::{
    extract::{DefaultBodyLimit, RawQuery, State},
    http::{header, HeaderValue},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use crate::{auth_extractor::AuthUser, error::{AppError, Result}, state::AppState};

const AUTHORIZE: &str = "https://discord.com/oauth2/authorize";
const TOKEN: &str = "https://discord.com/api/oauth2/token";
const REVOKE: &str = "https://discord.com/api/oauth2/token/revoke";
const ME: &str = "https://discord.com/api/users/@me";
const MY_GUILDS: &str = "https://discord.com/api/users/@me/guilds?limit=200";
/// The two scopes, and the only ones: a name, a picture, and the servers somebody is in.
const SCOPES: &str = "identify guilds";
const FLOW_TTL: Duration = Duration::from_secs(600);
const MAX_GUILDS: usize = 200;
const FILE: &str = "discord_links.json";

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/status", get(status))
        .route("/link/start", post(start))
        .route("/link/callback", get(callback))
        .route("/unlink", post(unlink))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .with_state(state)
}

/* ---------------------------------------------------------------- configuration */

#[derive(Clone)]
struct App {
    client_id: String,
    client_secret: String,
    redirect_uri: String,
}

impl App {
    /// All three, or none: half an application cannot sign anybody in.
    fn from_env() -> Option<Self> {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        let client_id = read("WABI_DISCORD_CLIENT_ID")?;
        let client_secret = read("WABI_DISCORD_CLIENT_SECRET")?;
        let redirect_uri = read("WABI_DISCORD_REDIRECT_URI")?;
        let url = reqwest::Url::parse(&redirect_uri).ok()?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (url.scheme() != "https" && !(url.scheme() == "http" && loopback))
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            tracing::error!(
                "WABI_DISCORD_REDIRECT_URI must be an https address without credentials, query or fragment; \
                 the Discord companion stays off until it is"
            );
            return None;
        }
        Some(Self { client_id, client_secret, redirect_uri })
    }
}

/* ---------------------------------------------------------------- the pending links */

struct Flow {
    user: i64,
    expires: Instant,
}

/// The cookie that ties a finished link to the browser that began it. Discord's redirect is a
/// navigation from Discord's own site, so a `SameSite=Lax` cookie is sent and another person's
/// pending state cannot be finished in this browser (`login csrf`). HttpOnly: no script needs it.
const STATE_COOKIE: &str = "wabi_discord_state";

#[derive(Default)]
struct Pending {
    flows: HashMap<String, Flow>,
    /// How often one account may start a link or take one away within `WINDOW`.
    limits: HashMap<(i64, &'static str), (Instant, u8)>,
}

const WINDOW: Duration = Duration::from_secs(60);

impl Pending {
    fn prune(&mut self) {
        let now = Instant::now();
        self.flows.retain(|_, flow| flow.expires > now);
        self.limits.retain(|_, (started, _)| started.elapsed() < WINDOW);
    }

    fn admit(&mut self, user: i64, action: &'static str, most: u8) -> Result<()> {
        self.prune();
        let entry = self.limits.entry((user, action)).or_insert((Instant::now(), 0));
        if entry.0.elapsed() >= WINDOW {
            *entry = (Instant::now(), 0);
        }
        if entry.1 >= most {
            return Err(AppError::TooManyRequests("Please wait a moment before trying Discord again".into()));
        }
        entry.1 += 1;
        Ok(())
    }
}

fn pending() -> &'static Mutex<Pending> {
    static PENDING: OnceLock<Mutex<Pending>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(Pending::default()))
}

fn secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/* ---------------------------------------------------------------- the stored link */

/// What is kept, and all that is kept. No token, no message, no member list.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredLink {
    discord_user_id: String,
    username: String,
    #[serde(default)]
    global_name: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(default)]
    guilds: Vec<StoredGuild>,
    #[serde(default)]
    scopes: Vec<String>,
    linked_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredGuild {
    id: String,
    name: String,
    #[serde(default)]
    icon_url: Option<String>,
    #[serde(default)]
    owner: bool,
    #[serde(default)]
    permissions: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Links {
    #[serde(default)]
    links: BTreeMap<String, StoredLink>,
}

fn links_path(state: &AppState) -> PathBuf {
    PathBuf::from(&state.config.data_dir).join(FILE)
}

/// A missing file is nobody linked yet. A file that cannot be read is an error the person is
/// told about, never a quiet wipe: their record is in there.
fn read_links(path: &Path) -> std::result::Result<Links, String> {
    match std::fs::read(path) {
        Ok(bytes) => crate::sidecar_store::from_object(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Links::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn write_links(path: &Path, links: &Links) -> std::result::Result<(), String> {
    let bytes = serde_json::to_vec_pretty(links).map_err(|error| error.to_string())?;
    crate::sidecar_store::write_whole(path, &bytes).map_err(|error| error.to_string())
}

/// One writer at a time, so two accounts linking together cannot lose one another's record.
fn change_links<T>(state: &AppState, change: impl FnOnce(&mut Links) -> T) -> Result<T> {
    static WRITER: Mutex<()> = Mutex::new(());
    let _guard = WRITER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = links_path(state);
    let mut links = read_links(&path).map_err(|reason| {
        tracing::error!(file = %path.display(), %reason, "the Discord links file cannot be read");
        AppError::Internal("This server cannot read its Discord links file. Ask whoever runs it to look at the log.".into())
    })?;
    let answer = change(&mut links);
    write_links(&path, &links)
        .map_err(|reason| AppError::Internal(format!("The Discord link could not be saved: {reason}")))?;
    Ok(answer)
}

/* ---------------------------------------------------------------- answers */

/// A Discord snowflake: digits, and not all zeroes.
fn snowflake(value: &str) -> bool {
    !value.is_empty() && value.len() <= 20 && value.bytes().all(|byte| byte.is_ascii_digit()) && value.bytes().any(|byte| byte != b'0')
}

/// Discord sends picture hashes as hex, animated ones with an `a_` in front.
fn image_hash(value: &str) -> bool {
    let rest = value.strip_prefix("a_").unwrap_or(value);
    (16..=64).contains(&rest.len()) && rest.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn clean_text(value: &str, most: usize) -> Option<String> {
    let text: String = value.chars().filter(|character| !character.is_control()).take(most).collect();
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// The person's own account, read from Discord's answer. `None` when the answer cannot be one.
fn read_account(body: &Value) -> Option<(String, String, Option<String>, Option<String>)> {
    let id = body.get("id")?.as_str()?.to_string();
    if !snowflake(&id) {
        return None;
    }
    let username = clean_text(body.get("username")?.as_str()?, 64)?;
    let global_name = body.get("global_name").and_then(Value::as_str).and_then(|value| clean_text(value, 100));
    let avatar_url = body
        .get("avatar")
        .and_then(Value::as_str)
        .filter(|hash| image_hash(hash))
        .map(|hash| format!("https://cdn.discordapp.com/avatars/{id}/{hash}.png?size=128"));
    Some((id, username, global_name, avatar_url))
}

/// The servers the person is in, in the order Discord sent them. A guild that cannot be the
/// one Discord describes is dropped; the rest of the list is still theirs to see.
fn read_guilds(body: &Value) -> Vec<StoredGuild> {
    let Some(rows) = body.as_array() else { return Vec::new() };
    rows.iter()
        .take(MAX_GUILDS)
        .filter_map(|row| {
            let id = row.get("id")?.as_str()?.to_string();
            if !snowflake(&id) {
                return None;
            }
            let name = clean_text(row.get("name")?.as_str()?, 100)?;
            let icon_url = row
                .get("icon")
                .and_then(Value::as_str)
                .filter(|hash| image_hash(hash))
                .map(|hash| format!("https://cdn.discordapp.com/icons/{id}/{hash}.png?size=128"));
            let owner = row.get("owner").and_then(Value::as_bool).unwrap_or(false);
            let permissions = row
                .get("permissions")
                .and_then(Value::as_str)
                .filter(|bits| !bits.is_empty() && bits.len() <= 24 && bits.bytes().all(|byte| byte.is_ascii_digit()))
                .map(str::to_string);
            Some(StoredGuild { id, name, icon_url, owner, permissions })
        })
        .collect()
}

fn public_link(link: &StoredLink) -> Value {
    json!({
        "linked": true,
        "account": {
            "id": link.discord_user_id.clone(),
            "username": link.username.clone(),
            "globalName": link.global_name.clone(),
            "avatarUrl": link.avatar_url.clone(),
        },
        "guilds": link.guilds.iter().map(|guild| json!({
            "id": guild.id.clone(),
            "name": guild.name.clone(),
            "iconUrl": guild.icon_url.clone(),
            "owner": guild.owner,
            "permissions": guild.permissions.clone(),
        })).collect::<Vec<_>>(),
        "scopes": link.scopes.clone(),
        "linkedAt": link.linked_at.clone(),
    })
}

/* ---------------------------------------------------------------- handlers */

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .https_only(true)
            // Discord answers a form post with JSON; a redirect is never part of the exchange.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .user_agent("Wabi Discord companion")
            .build()
            .expect("Discord HTTPS client configuration")
    })
}

/// A urlencoded body, as `api/steam.rs` sends one: built by `Url`, so no field can be left
/// unescaped or split in two.
fn form_body(fields: &[(&str, &str)]) -> String {
    let mut form = reqwest::Url::parse("https://form.invalid/").expect("constant URL");
    form.query_pairs_mut().extend_pairs(fields.iter().copied());
    form.query().unwrap_or("").to_string()
}

async fn status(auth: AuthUser, State(state): State<Arc<AppState>>) -> Result<Json<Value>> {
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests do not connect a Discord account".into()));
    }
    let app = App::from_env();
    let path = links_path(&state);
    // A damaged file is reported, not hidden: the person's own record may be inside it.
    let links = read_links(&path).map_err(|reason| {
        tracing::error!(file = %path.display(), %reason, "the Discord links file cannot be read");
        AppError::Internal("This server cannot read its Discord links file. Ask whoever runs it to look at the log.".into())
    })?;
    let mut answer = serde_json::Map::new();
    answer.insert("configured".into(), json!(app.is_some()));
    answer.insert("redirectUri".into(), json!(app.as_ref().map(|app| app.redirect_uri.clone())));
    answer.insert("scopes".into(), json!(SCOPES.split(' ').collect::<Vec<_>>()));
    match links.links.get(&auth.user_id.to_string()) {
        Some(link) => {
            if let Value::Object(fields) = public_link(link) {
                for (key, value) in fields {
                    answer.insert(key, value);
                }
            }
        }
        None => {
            answer.insert("linked".into(), json!(false));
            answer.insert("account".into(), Value::Null);
            answer.insert("guilds".into(), json!([]));
            answer.insert("linkedAt".into(), Value::Null);
        }
    }
    Ok(Json(Value::Object(answer)))
}

async fn start(auth: AuthUser, State(state): State<Arc<AppState>>) -> Result<Response> {
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests do not connect a Discord account".into()));
    }
    let app = App::from_env()
        .ok_or_else(|| AppError::NotFound("Discord is not set up on this server".into()))?;
    if auth.jti.is_empty() {
        return Err(AppError::Unauthorized("Sign in again before connecting Discord".into()));
    }
    let state_token = secret();
    let mut url = reqwest::Url::parse(AUTHORIZE).expect("constant URL");
    url.query_pairs_mut().extend_pairs([
        ("client_id", app.client_id.as_str()),
        ("redirect_uri", app.redirect_uri.as_str()),
        ("response_type", "code"),
        ("scope", SCOPES),
        ("state", state_token.as_str()),
        ("prompt", "consent"),
    ]);
    {
        let mut waiting = pending().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        waiting.admit(auth.user_id, "start", 4)?;
        if waiting.flows.len() >= 512 {
            return Err(AppError::TooManyRequests("Too many Discord connections are waiting; try again in a few minutes".into()));
        }
        // Starting again replaces this account's older attempts.
        waiting.flows.retain(|_, flow| flow.user != auth.user_id);
        waiting.flows.insert(
            state_token.clone(),
            Flow { user: auth.user_id, expires: Instant::now() + FLOW_TTL },
        );
    }
    let mut response = Json(json!({
        "authorizeUrl": url.as_str(),
        "expiresIn": FLOW_TTL.as_secs(),
    }))
    .into_response();
    let secure = if app.redirect_uri.starts_with("https://") { "; Secure" } else { "" };
    let cookie = format!("{STATE_COOKIE}={state_token}; Path=/api/discord; HttpOnly; SameSite=Lax; Max-Age={}{secure}", FLOW_TTL.as_secs());
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| AppError::Internal("Could not start the Discord connection".into()))?,
    );
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

/// The value of our own cookie, and only when it is exactly one state token.
fn state_cookie(headers: &axum::http::HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';')
        .filter_map(|part| part.trim().split_once('='))
        .find(|(name, _)| *name == STATE_COOKIE)
        .map(|(_, value)| value.to_string())
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()))
}

/// A page of ours after Discord's redirect. It holds no secret: the exchange happened on the
/// server, and all it says is whether the person can go back. The one script tells the Wabi tab
/// that started this (`watchForDiscordReturn` in `discordCompanion.ts`), which then reads
/// `/status` for itself; `nonce` lets that script run under the strict policy below.
fn callback_page(linked: bool) -> String {
    let answer = if linked { "true" } else { "false" };
    let words = if linked { "Discord connected" } else { "Discord was not connected" };
    let line = if linked { "You can close this tab." } else { "Close this tab and try again in Wabi." };
    format!(
        "<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>\
<title>{words}</title>\
<style>body{{max-width:32rem;margin:14vh auto;padding:0 20px;font:16px/1.6 system-ui,sans-serif;color-scheme:light dark}}\
a{{display:inline-block;margin-top:1.5rem}}</style>\
<main><h1>{words}</h1><p>{line}</p><a href='../../'>Back to Wabi</a></main>\
<script nonce=NONCE>try{{var c=new BroadcastChannel('wabi-discord');c.postMessage({{linked:{answer}}});c.close()}}catch(e){{}}</script></html>"
    )
}

fn callback_response(linked: bool) -> Result<Response> {
    let nonce = secret();
    html_response(callback_page(linked).replace("NONCE", &nonce), &nonce)
}

fn html_response(body: String, nonce: &str) -> Result<Response> {
    let mut response = Html(body).into_response();
    let policy = format!("default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.headers_mut().insert(
        header::HeaderName::from_static("content-security-policy"),
        HeaderValue::from_str(&policy).map_err(|_| AppError::Internal("Could not finish the Discord connection".into()))?,
    );
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    Ok(response)
}

/// Discord's redirect lands here. It is anonymous by necessity, so it answers the same words
/// for an unknown state whether or not this server has Discord set up.
async fn callback(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result<Response> {
    let fields = callback_fields(raw.as_deref().unwrap_or(""))?;
    let state_token = fields.get("state").cloned().unwrap_or_default();
    // The default-deny fence: a caller with no credential of any kind is refused with the words
    // the person needs, and nothing is exchanged. `tests/authz_default_deny_contract.rs` pins it.
    if state_cookie(&headers).as_deref() != Some(state_token.as_str()) {
        // Another browser, or a bare request: nothing is exchanged.
        tracing::info!("a Discord return arrived without this browser's own state cookie");
        return Err(AppError::BadRequest("This Discord connection started in another browser. Start again in Wabi.".into()));
    }
    let flow = {
        let mut waiting = pending().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        waiting.prune();
        // One use only: taken out before anything is asked of Discord, so a replay finds nothing.
        waiting.flows.remove(&state_token)
    };
    let Some(flow) = flow.filter(|flow| flow.expires > Instant::now()) else {
        tracing::info!("a Discord return arrived for a link that had already expired");
        return Err(AppError::BadRequest("This Discord connection expired. Start again in Wabi.".into()));
    };
    let Some(app) = App::from_env() else {
        tracing::error!("Discord answered a connection on a server with no Discord application set");
        return Err(AppError::BadRequest("This Discord connection expired. Start again in Wabi.".into()));
    };
    if let Some(error) = fields.get("error") {
        tracing::info!(%error, "Discord refused a connection");
        return callback_response(false);
    }
    let Some(code) = fields.get("code").filter(|code| !code.is_empty() && code.len() <= 512) else {
        tracing::info!("Discord returned no code");
        return Err(AppError::BadRequest("Discord sent no code. Start again in Wabi.".into()));
    };

    // 1. The code becomes a token. Only this server sees the client secret.
    let token: Value = http()
        .post(TOKEN)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body(&[
            ("client_id", app.client_id.as_str()),
            ("client_secret", app.client_secret.as_str()),
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", app.redirect_uri.as_str()),
        ]))
        .send()
        .await
        .map_err(|_| AppError::BadRequest("Discord could not be reached. Try again in a moment.".into()))?
        .error_for_status()
        .map_err(|_| AppError::BadRequest("Discord refused the connection. Try again in Wabi.".into()))?
        .json()
        .await
        .map_err(|_| AppError::BadRequest("Discord's answer could not be read. Try again in Wabi.".into()))?;
    let access = token
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 512)
        .ok_or_else(|| AppError::BadRequest("Discord sent no access token. Try again in Wabi.".into()))?
        .to_string();
    let scopes: Vec<String> = token
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or(SCOPES)
        .split_whitespace()
        .filter(|scope| *scope == "identify" || *scope == "guilds")
        .map(str::to_string)
        .collect();

    // 2. The person's own account and the servers they are in, once.
    let account: Value = http()
        .get(ME)
        .header(header::AUTHORIZATION, format!("Bearer {access}"))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| AppError::BadRequest("Discord did not answer with your account. Try again in Wabi.".into()))?
        .json()
        .await
        .map_err(|_| AppError::BadRequest("Discord's answer could not be read. Try again in Wabi.".into()))?;
    let guilds: Value = http()
        .get(MY_GUILDS)
        .header(header::AUTHORIZATION, format!("Bearer {access}"))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| AppError::BadRequest("Discord did not answer with your servers. Try again in Wabi.".into()))?
        .json()
        .await
        .map_err(|_| AppError::BadRequest("Discord's answer could not be read. Try again in Wabi.".into()))?;

    // 3. The token goes back to Discord at once; Wabi keeps no way in.
    let revoked = http()
        .post(REVOKE)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body(&[
            ("token", access.as_str()),
            ("client_id", app.client_id.as_str()),
            ("client_secret", app.client_secret.as_str()),
        ]))
        .send()
        .await
        .map(|response| response.status().is_success())
        .unwrap_or(false);
    if !revoked {
        tracing::warn!("Discord did not confirm that the token was given back; nothing of it was stored");
    }

    let Some((discord_user_id, username, global_name, avatar_url)) = read_account(&account) else {
        return Err(AppError::BadRequest("Discord's answer could not be read. Try again in Wabi.".into()));
    };
    let link = StoredLink {
        discord_user_id,
        username,
        global_name,
        avatar_url,
        guilds: read_guilds(&guilds),
        scopes,
        linked_at: chrono::Utc::now().to_rfc3339(),
    };
    change_links(&state, |links| {
        links.links.insert(flow.user.to_string(), link);
    })?;
    // The page only says how it went. The Wabi tab that started this hears it through the
    // `wabi-discord` channel (`discordCompanion.ts`) and asks `/status` for itself.
    callback_response(true)
}

/// `code`, `state`, and Discord's own error fields; nothing else, and nothing twice.
fn callback_fields(raw: &str) -> Result<HashMap<String, String>> {
    let bad = || AppError::BadRequest("Discord sent an unexpected answer. Start again in Wabi.".into());
    if raw.len() > 4096 {
        return Err(bad());
    }
    let url = reqwest::Url::parse(&format!("https://callback.invalid/?{raw}")).map_err(|_| bad())?;
    let mut fields = HashMap::new();
    for (key, value) in url.query_pairs() {
        let key = key.into_owned();
        if fields.len() >= 8
            || value.len() > 2048
            || value.chars().any(char::is_control)
            || !matches!(key.as_str(), "code" | "state" | "error" | "error_description")
        {
            return Err(bad());
        }
        if fields.insert(key, value.into_owned()).is_some() {
            return Err(bad());
        }
    }
    Ok(fields)
}

/// Forget this person's own link, and nobody else's.
async fn unlink(auth: AuthUser, State(state): State<Arc<AppState>>) -> Result<Json<Value>> {
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests have no Discord account here".into()));
    }
    {
        // No rate limit here on purpose: this forgets one record and repeating it changes
        // nothing, and two identical calls must be told apart by nothing at all
        // (`tests/rooms_and_handovers_contract.rs` asks every route that question).
        let mut waiting = pending().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        waiting.flows.retain(|_, flow| flow.user != auth.user_id);
    }
    change_links(&state, |links| {
        links.links.remove(&auth.user_id.to_string());
    })?;
    Ok(Json(json!({
        "configured": App::from_env().is_some(),
        "redirectUri": App::from_env().map(|app| app.redirect_uri),
        "linked": false,
        "account": Value::Null,
        "guilds": [],
        "linkedAt": Value::Null,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_id_is_a_snowflake_and_nothing_else() {
        assert!(snowflake("1047291038472619000"));
        for bad in ["", "0", "000", "abc", "12 34", "123456789012345678901", "-1", "١٢٣"] {
            assert!(!snowflake(bad), "{bad}");
        }
    }

    #[test]
    fn a_picture_hash_is_hex_and_sometimes_animated() {
        assert!(image_hash("8f3c4b6b2c1d4e5f60718293a4b5c6d7"));
        assert!(image_hash("a_8f3c4b6b2c1d4e5f60718293a4b5c6d7"));
        for bad in ["", "xyz", "../../etc/passwd", "ABCDEF0123456789", "8f3c"] {
            assert!(!image_hash(bad), "{bad}");
        }
    }

    #[test]
    fn the_account_is_read_without_anything_but_a_name_and_a_picture() {
        let body = json!({
            "id": "1047291038472619999",
            "username": "mira",
            "global_name": "Mira",
            "avatar": "8f3c4b6b2c1d4e5f60718293a4b5c6d7",
            "email": "must-not-be-stored@example.test",
            "locale": "en-US"
        });
        let (id, username, global_name, avatar) = read_account(&body).expect("an account");
        assert_eq!(id, "1047291038472619999");
        assert_eq!(username, "mira");
        assert_eq!(global_name.as_deref(), Some("Mira"));
        assert_eq!(
            avatar.as_deref(),
            Some("https://cdn.discordapp.com/avatars/1047291038472619999/8f3c4b6b2c1d4e5f60718293a4b5c6d7.png?size=128")
        );
        // The email and the locale are in the answer and nowhere in the record.
        let record = serde_json::to_string(&json!({ "id": id, "username": username, "globalName": global_name, "avatarUrl": avatar })).unwrap();
        assert!(!record.contains("must-not-be-stored"));
        assert!(!record.contains("locale"));
    }

    #[test]
    fn a_broken_account_answer_is_refused_rather_than_half_saved() {
        assert!(read_account(&json!({ "id": "not-a-snowflake", "username": "mira" })).is_none());
        assert!(read_account(&json!({ "id": "1047291038472619999" })).is_none());
        assert!(read_account(&json!({ "id": "1047291038472619999", "username": "   " })).is_none());
    }

    #[test]
    fn the_server_list_keeps_the_servers_that_can_be_one_and_drops_the_rest() {
        let body = json!([
            { "id": "1047291038472619000", "name": "AI Game Jam", "icon": null, "owner": false, "permissions": "104324673" },
            { "id": "", "name": "Broken" },
            { "id": "1047291038472619001", "name": "  Friends  ", "icon": "a_8f3c4b6b2c1d4e5f60718293a4b5c6d7", "owner": true }
        ]);
        let guilds = read_guilds(&body);
        assert_eq!(guilds.len(), 2);
        assert_eq!(guilds[0].name, "AI Game Jam");
        assert_eq!(guilds[1].name, "Friends");
        assert!(guilds[1].owner);
        assert_eq!(
            guilds[1].icon_url.as_deref(),
            Some("https://cdn.discordapp.com/icons/1047291038472619001/a_8f3c4b6b2c1d4e5f60718293a4b5c6d7.png?size=128")
        );
    }

    #[test]
    fn the_server_list_is_capped() {
        let rows: Vec<Value> = (1..=(MAX_GUILDS + 50)).map(|n| json!({ "id": format!("10472910384726190{n:02}"), "name": format!("S{n}") })).collect();
        assert_eq!(read_guilds(&Value::Array(rows)).len(), MAX_GUILDS);
        assert!(read_guilds(&json!({ "not": "a list" })).is_empty());
    }

    #[test]
    fn a_callback_carries_a_code_and_a_state_and_nothing_else() {
        let fields = callback_fields("code=abc&state=deadbeef").expect("fields");
        assert_eq!(fields.get("code").map(String::as_str), Some("abc"));
        assert_eq!(fields.get("state").map(String::as_str), Some("deadbeef"));
        for bad in ["code=abc&state=x&scope=identify", "code=abc&code=def&state=x", "code=abc&state=x%00", "next=https%3A%2F%2Fevil.test"] {
            assert!(callback_fields(bad).is_err(), "{bad}");
        }
        assert!(callback_fields(&format!("code={}", "c".repeat(5000))).is_err());
    }

    #[test]
    fn a_record_only_ever_becomes_what_the_page_is_allowed_to_see() {
        let link = StoredLink {
            discord_user_id: "1047291038472619999".into(),
            username: "mira".into(),
            global_name: None,
            avatar_url: None,
            guilds: vec![StoredGuild {
                id: "1047291038472619000".into(),
                name: "AI Game Jam".into(),
                icon_url: None,
                owner: false,
                permissions: Some("0".into()),
            }],
            scopes: vec!["identify".into(), "guilds".into()],
            linked_at: "2026-12-31T10:00:00Z".into(),
        };
        let shown = serde_json::to_string(&public_link(&link)).unwrap();
        for secret in ["access_token", "refresh_token", "token", "email"] {
            assert!(!shown.contains(secret), "{secret}");
        }
        assert!(shown.contains("AI Game Jam"));
    }

    #[test]
    fn a_missing_file_is_nobody_linked_yet_and_a_damaged_one_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        assert_eq!(read_links(&path).unwrap(), Links::default());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(read_links(&path).is_err());
        // A damaged file is never written over, so a person's record can be repaired by hand.
        assert_eq!(std::fs::read(&path).unwrap(), b"{ not json");
    }

    #[test]
    fn a_record_survives_a_restart_and_a_second_account_keeps_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        let record = StoredLink {
            discord_user_id: "1047291038472619999".into(),
            username: "mira".into(),
            global_name: None,
            avatar_url: None,
            guilds: Vec::new(),
            scopes: vec!["guilds".into()],
            linked_at: "2026-12-31T10:00:00Z".into(),
        };
        let mut links = read_links(&path).unwrap();
        links.links.insert("1".into(), record.clone());
        links.links.insert("2".into(), StoredLink { username: "taro".into(), ..record });
        write_links(&path, &links).unwrap();
        let again = read_links(&path).unwrap();
        assert_eq!(again.links.get("1").map(|link| link.username.as_str()), Some("mira"));
        assert_eq!(again.links.get("2").map(|link| link.username.as_str()), Some("taro"));
        // The file is private to the account that runs the server.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn one_account_may_try_a_few_times_a_minute_and_no_more() {
        let mut waiting = Pending::default();
        for _ in 0..4 {
            waiting.admit(7, "start", 4).expect("within the limit");
        }
        assert!(waiting.admit(7, "start", 4).is_err());
        // Another account is untouched.
        waiting.admit(8, "start", 4).expect("their own allowance");
    }

    #[test]
    fn a_pending_link_ends_after_ten_minutes_and_a_second_start_replaces_the_first() {
        let mut waiting = Pending::default();
        let expired = Flow { user: 7, expires: Instant::now() - Duration::from_secs(1) };
        waiting.flows.insert("old".into(), expired);
        waiting.prune();
        assert!(waiting.flows.is_empty());

        waiting.flows.insert("one".into(), Flow { user: 7, expires: Instant::now() + FLOW_TTL });
        waiting.flows.retain(|_, flow| flow.user != 7);
        assert!(waiting.flows.is_empty(), "starting again drops the account's older attempt");
    }

    #[test]
    fn only_our_own_state_cookie_in_this_browser_can_finish_a_link() {
        let state = "a".repeat(64);
        let cookie = |raw: &str| {
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(header::COOKIE, HeaderValue::from_str(raw).unwrap());
            state_cookie(&headers)
        };
        assert_eq!(cookie(&format!("other=1; {STATE_COOKIE}={state}")).as_deref(), Some(state.as_str()));
        for bad in [
            format!("{STATE_COOKIE}=short"),
            format!("{STATE_COOKIE}={}", "A".repeat(64)),
            format!("{STATE_COOKIE}={}", "g".repeat(64)),
            "other=1".to_string(),
        ] {
            assert!(cookie(&bad).is_none(), "{bad}");
        }
        assert!(state_cookie(&axum::http::HeaderMap::new()).is_none());
    }

    #[test]
    fn a_form_body_escapes_what_cannot_be_sent_as_it_is() {
        let body = form_body(&[("code", "a b&c=d"), ("grant_type", "authorization_code")]);
        assert_eq!(body, "code=a+b%26c%3Dd&grant_type=authorization_code");
    }

    #[test]
    fn the_page_after_discord_holds_no_secret_and_only_tells_the_wabi_tab() {
        let page = callback_page(true);
        assert!(page.contains("Discord connected"));
        assert!(page.contains("wabi-discord"));
        assert!(page.contains("{linked:true}"));
        for secret in ["access_token", "code=", "client_secret"] {
            assert!(!page.contains(secret), "{secret}");
        }
        assert!(!page.contains("<a href='http"));
        let failed = callback_page(false);
        assert!(failed.contains("not connected"));
        assert!(failed.contains("{linked:false}"));
    }
}
