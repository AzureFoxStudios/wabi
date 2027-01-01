//! The Discord companion's one connection: official OAuth, two scopes, and nothing else.
//!
//! `POST /link/start` hands a signed-in person Discord's own sign-in address with `identify` and
//! `guilds`. Discord comes back to `/link/callback` on this server, which exchanges the code (the
//! client secret never leaves the server), reads the person's own name, picture and server list
//! once and gives the token straight back. The page it answers with shows a short code. Only the
//! Wabi window that started, signed in to the same account, can turn that code into a record
//! (`POST /link/complete`); in the same browser it does so by itself. So the sign-in may happen in
//! another browser than Wabi, as it must for the desktop app and a phone, and a sign-in address
//! passed on to somebody else connects nothing. `api/steam.rs` works the same way.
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
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::IpAddr,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use super::games::{account, bad, no_store};
use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    sidecar_store::SidecarError,
    state::AppState,
};

/// Where a person signs in, and what Discord calls itself in every answer (`iss`, RFC 9207).
const DISCORD: &str = "https://discord.com";
/// The two scopes, and the only ones: a name, a picture, and the servers somebody is in.
const SCOPES: &str = "identify guilds";
const FLOW_TTL: Duration = Duration::from_secs(600);
const MAX_FLOWS: usize = 512;
const MAX_GUILDS: usize = 200;
/// Channels a person keeps in their list, over all their servers.
const MAX_PLACES: usize = 200;
/// More than 200 servers with every field at its longest take.
const MAX_ANSWER: usize = 2 * 1024 * 1024;
/// How often a code may be mistyped before the connection has to start again.
const MAX_MISSES: u8 = 5;
/// How many answers of Discord's one connection takes. Somebody may go there again.
const MAX_ASKS: u8 = 5;
/// How long the page after Discord waits. The work itself goes on; a request here ends after 30 seconds.
const PATIENCE: Duration = Duration::from_secs(20);
pub const FILE: &str = "discord_links.json";

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/status", get(status))
        .route("/link/start", post(start))
        .route("/link/callback", get(callback))
        .route("/link/complete", post(complete))
        .route("/places", put(places))
        .route("/unlink", post(unlink))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(axum::middleware::from_fn(no_store))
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
        let read = |name: &str| std::env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        let app = Self {
            client_id: read("WABI_DISCORD_CLIENT_ID")?,
            client_secret: read("WABI_DISCORD_CLIENT_SECRET")?,
            redirect_uri: read("WABI_DISCORD_REDIRECT_URI")?,
        };
        if !redirect_allowed(&app.redirect_uri) {
            static SAID: std::sync::Once = std::sync::Once::new();
            SAID.call_once(|| {
                tracing::error!(
                    "WABI_DISCORD_REDIRECT_URI must be an https address (http only inside your own network) without \
                     credentials, query or fragment; the Discord companion stays off until it is"
                )
            });
            return None;
        }
        Some(app)
    }
}

/// Https anywhere, plain http only for an address inside somebody's own network. What could be
/// overheard there is a code that is worth nothing without the client secret and `verifier`.
fn redirect_allowed(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else { return false };
    let Some(host) = url.host_str() else { return false };
    (url.scheme() == "https" || (url.scheme() == "http" && at_home(host)))
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn at_home(host: &str) -> bool {
    match host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
        // 100.64.0.0/10 as well: private access gives such addresses.
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])),
        Ok(IpAddr::V6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00 || (ip.segments()[0] & 0xffc0) == 0xfe80,
        Err(_) => !host.contains('.') || [".local", ".lan", ".home.arpa", ".internal"].iter().any(|end| host.ends_with(end)),
    }
}

/// Where the server asks. Discord itself, except in our own checks: those put a stand-in on this
/// same computer, and no other address is taken. The person's browser always goes to Discord.
fn api_base() -> String {
    std::env::var("WABI_DISCORD_STAND_IN")
        .ok()
        .and_then(|raw| stand_in(raw.trim()))
        .unwrap_or_else(|| format!("{DISCORD}/api"))
}

fn stand_in(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw).ok()?;
    let here = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
    let plain = url.scheme() == "http" && url.path() == "/" && url.query().is_none() && url.username().is_empty() && url.password().is_none();
    (here && plain).then(|| url.origin().ascii_serialization())
}

/* ---------------------------------------------------------------- the pending links */

struct Flow {
    owner: u64,
    /// The Wabi name the page after Discord shows, so that a person sees whose account it is.
    owner_name: String,
    expires: Instant,
    /// Held by the Wabi window that started; never in an address.
    proof: [u8; 32],
    /// PKCE: the code Discord sends is worth nothing without it.
    verifier: String,
    asks: u8,
    stage: Stage,
}

/// `answer` says which answer of Discord's it came from, so that loading that page again shows the
/// same page and asks nothing twice.
enum Stage {
    Waiting,
    /// Discord sent the browser back and the server is asking for name and list.
    Asking { answer: [u8; 32] },
    Missed { answer: [u8; 32], miss: Miss },
    /// Read, and held here until the window that started says the code. `kept`: it did, and a
    /// window that never got the answer may ask again.
    Read { answer: [u8; 32], link: Box<StoredLink>, code: String, misses: u8, kept: bool },
}

#[derive(Default)]
pub struct Pending {
    flows: HashMap<String, Flow>,
    /// How often one account may do a thing within `WINDOW`.
    limits: HashMap<(u64, &'static str), (Instant, u8)>,
}

const WINDOW: Duration = Duration::from_secs(60);

impl Pending {
    fn prune(&mut self) {
        let now = Instant::now();
        self.flows.retain(|_, flow| flow.expires > now);
        self.limits.retain(|_, (started, _)| started.elapsed() < WINDOW);
    }

    fn admit(&mut self, user: u64, action: &'static str, most: u8) -> Result<()> {
        self.prune();
        let entry = self.limits.entry((user, action)).or_insert((Instant::now(), 0));
        if entry.1 >= most {
            return Err(AppError::TooManyRequests("Please wait a moment before trying Discord again".into()));
        }
        entry.1 += 1;
        Ok(())
    }
}

fn secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Eight letters and digits that nobody mixes up when they type them from one screen to another.
fn short_code() -> String {
    const LETTERS: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let mut bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| LETTERS[usize::from(byte % 32)] as char).collect()
}

/// What a person typed: spaces, dashes and small letters don't matter.
fn typed_code(raw: &str) -> String {
    raw.chars().filter(char::is_ascii_alphanumeric).take(16).collect::<String>().to_ascii_uppercase()
}

fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |seen, (a, b)| seen | (a ^ b)) == 0
}

/* ---------------------------------------------------------------- the stored link */

/// What is kept, and all that is kept. No token, no message, no member list.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredLink {
    discord_user_id: String,
    username: String,
    #[serde(default)]
    global_name: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(default)]
    guilds: Vec<StoredGuild>,
    #[serde(default)]
    places: Vec<StoredPlace>,
    linked_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StoredGuild {
    id: String,
    name: String,
    #[serde(default)]
    icon_url: Option<String>,
    #[serde(default)]
    banner_url: Option<String>,
    #[serde(default)]
    owner: bool,
    #[serde(default)]
    permissions: Option<String>,
    /// How many people Discord said are in it, at `linked_at`.
    #[serde(default)]
    members: Option<u64>,
}

/// A channel somebody wants at hand. They pasted its link and gave it a name; nothing about it
/// was asked of Discord.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredPlace {
    guild_id: String,
    channel_id: String,
    name: String,
}

/// `discord_links.json`: one record per Wabi account.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Links {
    #[serde(default)]
    links: BTreeMap<String, StoredLink>,
}

fn file_trouble(error: SidecarError) -> AppError {
    tracing::error!(%error, file = FILE, "the Discord links cannot be used");
    AppError::Internal("This server cannot use its Discord links file. Ask whoever runs it to look at the log.".into())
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

/// One line without control characters or the marks that turn text around.
fn clean_text(value: &str, most: usize) -> Option<String> {
    let turns = |character: char| matches!(character, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let text: String = value.chars().filter(|character| !character.is_control() && !turns(*character)).take(most).collect();
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn picture(row: &Value, field: &str, folder: &str, id: &str, size: u16) -> Option<String> {
    let hash = row.get(field)?.as_str().filter(|hash| image_hash(hash))?;
    Some(format!("https://cdn.discordapp.com/{folder}/{id}/{hash}.webp?size={size}"))
}

/// The person's own account, read from Discord's answer. `None` when the answer cannot be one.
fn read_account(body: &Value) -> Option<StoredLink> {
    let id = body.get("id")?.as_str().filter(|id| snowflake(id))?.to_string();
    Some(StoredLink {
        username: clean_text(body.get("username")?.as_str()?, 64)?,
        global_name: body.get("global_name").and_then(Value::as_str).and_then(|value| clean_text(value, 100)),
        avatar_url: picture(body, "avatar", "avatars", &id, 128),
        discord_user_id: id,
        linked_at: chrono::Utc::now().to_rfc3339(),
        ..StoredLink::default()
    })
}

/// The servers the person is in, in the order Discord sent them. A guild that cannot be the
/// one Discord describes is dropped; the rest of the list is still theirs to see.
fn read_guilds(body: &Value) -> Option<Vec<StoredGuild>> {
    let rows = body.as_array()?;
    let mut seen = HashSet::new();
    Some(
        rows.iter()
            .filter_map(|row| {
                let id = row.get("id")?.as_str().filter(|id| snowflake(id))?.to_string();
                let digits = |bits: &&str| (1..=24).contains(&bits.len()) && bits.bytes().all(|byte| byte.is_ascii_digit());
                Some(StoredGuild {
                    name: clean_text(row.get("name")?.as_str()?, 100)?,
                    icon_url: picture(row, "icon", "icons", &id, 128),
                    banner_url: picture(row, "banner", "banners", &id, 1024),
                    owner: row.get("owner").and_then(Value::as_bool).unwrap_or(false),
                    permissions: row.get("permissions").and_then(Value::as_str).filter(digits).map(str::to_string),
                    members: row.get("approximate_member_count").and_then(Value::as_u64),
                    id,
                })
            })
            .filter(|guild| seen.insert(guild.id.clone()))
            .take(MAX_GUILDS)
            .collect(),
    )
}

/// What the page gets: this account's own record, or that there is none.
fn answer(link: Option<&StoredLink>) -> Value {
    let app = App::from_env();
    json!({
        "configured": app.is_some(),
        "redirectUri": app.map(|app| app.redirect_uri),
        "linked": link.is_some(),
        "account": link.map(|link| json!({
            "id": link.discord_user_id,
            "username": link.username,
            "globalName": link.global_name,
            "avatarUrl": link.avatar_url,
        })),
        "guilds": link.map(|link| link.guilds.as_slice()).unwrap_or_default(),
        "places": link.map(|link| link.places.as_slice()).unwrap_or_default(),
        "linkedAt": link.map(|link| link.linked_at.as_str()),
    })
}

/* ---------------------------------------------------------------- handlers */

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            // A redirect is never part of the exchange, and it could carry the token elsewhere.
            // `api_base` gives https, or a stand-in on this computer.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .user_agent("Wabi Discord companion")
            .build()
            .expect("Discord HTTP client configuration")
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
    let uid = account(&state, &auth).await?;
    let links = state.discord_links.get().map_err(file_trouble)?;
    Ok(Json(answer(links.links.get(&uid.to_string()))))
}

async fn start(auth: AuthUser, State(state): State<Arc<AppState>>) -> Result<Json<Value>> {
    let uid = account(&state, &auth).await?;
    let app = App::from_env().ok_or_else(|| AppError::NotFound("Discord is not set up on this server".into()))?;
    // Said now and not after the person went all the way through Discord.
    state.discord_links.get().map_err(file_trouble)?;
    let (ticket, proof, verifier) = (secret(), secret(), secret());
    let mut url = reqwest::Url::parse(DISCORD).and_then(|url| url.join("/oauth2/authorize")).expect("constant URL");
    url.query_pairs_mut().extend_pairs([
        ("client_id", app.client_id.as_str()),
        ("redirect_uri", app.redirect_uri.as_str()),
        ("response_type", "code"),
        ("scope", SCOPES),
        ("state", ticket.as_str()),
        ("prompt", "consent"),
        ("code_challenge", URL_SAFE_NO_PAD.encode(digest(&verifier)).as_str()),
        ("code_challenge_method", "S256"),
    ]);
    let mut pending = state.discord_pending.lock().await;
    pending.admit(uid, "start", 6)?;
    if pending.flows.len() >= MAX_FLOWS {
        return Err(AppError::TooManyRequests("Too many Discord connections are waiting; try again in a few minutes".into()));
    }
    // Starting again replaces this account's older attempts.
    pending.flows.retain(|_, flow| flow.owner != uid);
    pending.flows.insert(
        ticket.clone(),
        Flow { owner: uid, owner_name: auth.username, expires: Instant::now() + FLOW_TTL, proof: digest(&proof), verifier, asks: 0, stage: Stage::Waiting },
    );
    Ok(Json(json!({ "ticket": ticket, "proof": proof, "authorizeUrl": url.as_str(), "expiresIn": FLOW_TTL.as_secs() })))
}

/// `code`, `state`, `error` and `iss`, once each. Discord may add fields of its own to an answer,
/// so others are passed over instead of ending the connection.
fn callback_fields(raw: &str) -> Option<HashMap<&'static str, String>> {
    if raw.len() > 8192 {
        return None;
    }
    let url = reqwest::Url::parse(&format!("https://callback.invalid/?{raw}")).ok()?;
    let mut fields = HashMap::new();
    for (key, value) in url.query_pairs() {
        let Some(key) = ["code", "state", "error", "iss"].into_iter().find(|known| *known == key) else { continue };
        if value.len() > 1024 || value.chars().any(char::is_control) || fields.insert(key, value.into_owned()).is_some() {
            return None;
        }
    }
    Some(fields)
}

/// Why no connection came of it. The words are the page's own; none of Discord's text is shown.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Miss {
    /// No such connection, or older than ten minutes, or used already.
    Gone,
    /// The person pressed Cancel at Discord.
    Refused,
    /// Discord did not answer, or with something that cannot be read.
    Trouble,
}

/// Discord's redirect lands here. It is anonymous by necessity, so everybody without a waiting
/// connection gets the same page, whether or not this server has Discord set up.
async fn callback(State(state): State<Arc<AppState>>, headers: HeaderMap, RawQuery(raw): RawQuery) -> Response {
    let words = Words::of(&headers);
    let fields = callback_fields(raw.as_deref().unwrap_or("")).unwrap_or_default();
    let ticket = fields.get("state").cloned().unwrap_or_default();
    let answer = digest(raw.as_deref().unwrap_or(""));
    let verifier = {
        let mut pending = state.discord_pending.lock().await;
        pending.prune();
        let Some(flow) = pending.flows.get_mut(&ticket) else { return missed(words, "", Miss::Gone) };
        let (again, open) = match &flow.stage {
            Stage::Waiting => (false, true),
            Stage::Asking { answer: seen } => (*seen == answer, false),
            Stage::Missed { answer: seen, .. } => (*seen == answer, true),
            Stage::Read { answer: seen, kept, .. } => (*seen == answer, !kept),
        };
        if again {
            None
        } else if open && flow.asks < MAX_ASKS {
            flow.asks += 1;
            flow.stage = Stage::Asking { answer };
            Some(flow.verifier.clone())
        } else {
            return missed(words, "", Miss::Gone);
        }
    };
    if let Some(verifier) = verifier {
        // On its own: a closed tab or a dropped line must not leave the token where it is.
        let work = tokio::spawn(settle(state.clone(), ticket.clone(), answer, fields, verifier));
        let _ = tokio::time::timeout(PATIENCE, work).await;
    }
    match state.discord_pending.lock().await.flows.get(&ticket) {
        Some(Flow { stage: Stage::Read { kept: true, .. }, .. }) => page(words, words.done, &format!("<p>{}</p>", words.close), ""),
        Some(Flow { stage: Stage::Read { link, code, .. }, owner_name, .. }) => {
            read_page(words, link.global_name.as_deref().unwrap_or(&link.username), owner_name, &ticket, code)
        }
        Some(Flow { stage: Stage::Missed { miss, .. }, .. }) => missed(words, &ticket, *miss),
        Some(Flow { stage: Stage::Asking { .. }, .. }) => {
            let mut slow = page(words, words.wait, &format!("<p>{}</p>", words.slow), "");
            slow.headers_mut().insert(header::REFRESH, HeaderValue::from_static("3"));
            slow
        }
        _ => missed(words, "", Miss::Gone),
    }
}

/// Asks Discord and writes down in the waiting connection what came of it.
async fn settle(state: Arc<AppState>, ticket: String, answer: [u8; 32], fields: HashMap<&'static str, String>, verifier: String) {
    let read = if fields.get("iss").is_some_and(|issuer| issuer != DISCORD) {
        Err(Miss::Trouble)
    } else if let Some(error) = fields.get("error") {
        Err(if error == "access_denied" { Miss::Refused } else { Miss::Trouble })
    } else {
        match (App::from_env(), fields.get("code").filter(|code| !code.is_empty())) {
            (Some(app), Some(code)) => ask_discord(&app, code, &verifier).await.map_err(|step| {
                tracing::warn!(step, "a Discord connection failed");
                Miss::Trouble
            }),
            _ => Err(Miss::Trouble),
        }
    };
    let mut pending = state.discord_pending.lock().await;
    let Some(flow) = pending.flows.get_mut(&ticket).filter(|flow| matches!(&flow.stage, Stage::Asking { answer: seen } if *seen == answer)) else { return };
    flow.stage = match read {
        Ok(link) => Stage::Read { answer, link: Box::new(link), code: short_code(), misses: 0, kept: false },
        Err(miss) => Stage::Missed { answer, miss },
    };
}

/// Code, token, name, list, and the token back again. The error says which step it was.
async fn ask_discord(app: &App, code: &str, verifier: &str) -> std::result::Result<StoredLink, &'static str> {
    let base = api_base();
    let secrets = [("client_id", app.client_id.as_str()), ("client_secret", app.client_secret.as_str())];
    let post = |path: &str, fields: &[(&str, &str)]| {
        http()
            .post(format!("{base}{path}"))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form_body(&[&secrets[..], fields].concat()))
            .send()
    };
    let token = post(
        "/oauth2/token",
        &[("grant_type", "authorization_code"), ("code", code), ("redirect_uri", app.redirect_uri.as_str()), ("code_verifier", verifier)],
    );
    let token = body_of(token.await).await.ok_or("token")?;
    let access = token
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 512 && value.bytes().all(|byte| byte.is_ascii_graphic()))
        .ok_or("token")?;
    let ask = |path: &'static str| http().get(format!("{base}{path}")).header(header::AUTHORIZATION, format!("Bearer {access}")).send();
    let (person, servers) = tokio::join!(ask("/users/@me"), ask("/users/@me/guilds?limit=200&with_counts=true"));
    let (person, servers) = tokio::join!(body_of(person), body_of(servers));
    // The token goes back at once, also when one of the two answers was no good.
    let revoked = post("/oauth2/token/revoke", &[("token", access), ("token_type_hint", "access_token")]).await;
    if !revoked.is_ok_and(|response| response.status().is_success()) {
        tracing::warn!("Discord did not confirm that the token was given back; nothing of it is stored");
    }
    let mut link = person.as_ref().and_then(read_account).ok_or("account")?;
    link.guilds = servers.as_ref().and_then(read_guilds).ok_or("servers")?;
    Ok(link)
}

/// Discord's JSON, when the answer was a good one and not endless.
async fn body_of(response: reqwest::Result<reqwest::Response>) -> Option<Value> {
    let mut response = response.ok()?.error_for_status().ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_ANSWER - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Complete {
    ticket: String,
    proof: String,
    code: String,
}

/// The window that started says the code, and only now is anything written down.
async fn complete(auth: AuthUser, State(state): State<Arc<AppState>>, Json(body): Json<Complete>) -> Result<Json<Value>> {
    let uid = account(&state, &auth).await?;
    let mut pending = state.discord_pending.lock().await;
    pending.admit(uid, "complete", 20)?;
    let gone = || AppError::NotFound("This connection has run out; start again".into());
    let flow = pending.flows.get_mut(&body.ticket).filter(|flow| flow.owner == uid && same(&flow.proof, &digest(&body.proof))).ok_or_else(gone)?;
    let (link, code, misses, kept) = match &mut flow.stage {
        Stage::Read { link, code, misses, kept, .. } => (link, code, misses, kept),
        Stage::Missed { .. } => return Err(gone()),
        Stage::Waiting | Stage::Asking { .. } => return Err(AppError::Conflict("Finish at Discord first".into())),
    };
    if !same(&digest(code), &digest(&typed_code(&body.code))) {
        *misses += 1;
        if *misses >= MAX_MISSES {
            pending.flows.remove(&body.ticket);
            return Err(gone());
        }
        return Err(bad("This is not the code"));
    }
    if *kept {
        // The first answer got lost on the way, or a second tab holds the same connection.
        let links = state.discord_links.get().map_err(file_trouble)?;
        return Ok(Json(answer(links.links.get(&uid.to_string()))));
    }
    // Still under the lock, and used up only once it is on the disk: a full one can be tried again.
    let mut link = (**link).clone();
    let saved = state
        .discord_links
        .update(|links| {
            // The same person refreshing their list keeps the channels they put in it.
            if let Some(before) = links.links.get(&uid.to_string()).filter(|before| before.discord_user_id == link.discord_user_id) {
                link.places = before.places.clone();
                link.places.retain(|place| link.guilds.iter().any(|guild| guild.id == place.guild_id));
            }
            links.links.insert(uid.to_string(), link.clone());
            link
        })
        .map_err(file_trouble)?;
    *kept = true;
    Ok(Json(answer(Some(&saved))))
}

/// One change to the channels a person keeps at hand. Never the whole list: another device may
/// have changed it meanwhile.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
enum PlaceChange {
    /// Also gives a channel that is there already another name.
    Add(StoredPlace),
    /// The channel's id.
    Remove(String),
}

async fn places(auth: AuthUser, State(state): State<Arc<AppState>>, Json(mut body): Json<PlaceChange>) -> Result<Json<Value>> {
    let uid = account(&state, &auth).await?;
    state.discord_pending.lock().await.admit(uid, "places", 60)?;
    if let PlaceChange::Add(place) = &mut body {
        place.name = clean_text(&place.name, 100).ok_or_else(|| bad("Give the channel a name"))?;
        if !snowflake(&place.guild_id) || !snowflake(&place.channel_id) {
            return Err(bad("That is not a link to a Discord channel"));
        }
    }
    let link = state
        .discord_links
        .update(|links| {
            let Some(link) = links.links.get_mut(&uid.to_string()) else {
                return Err(AppError::NotFound("Connect Discord first".into()));
            };
            match body {
                PlaceChange::Remove(channel) => link.places.retain(|place| place.channel_id != channel),
                PlaceChange::Add(new) => {
                    if !link.guilds.iter().any(|guild| guild.id == new.guild_id) {
                        return Err(bad("That channel is in a server that is not in this list"));
                    }
                    match link.places.iter().position(|place| place.channel_id == new.channel_id) {
                        Some(at) => link.places[at] = new,
                        None if link.places.len() >= MAX_PLACES => return Err(bad("Too many channels in one list")),
                        None => link.places.push(new),
                    }
                }
            }
            Ok(link.clone())
        })
        .map_err(file_trouble)??;
    Ok(Json(answer(Some(&link))))
}

/// Forget this person's own link, and nobody else's. Works without a Discord application too, and never
/// has to wait: whoever wants out gets out. With nothing to forget, nothing is written.
async fn unlink(auth: AuthUser, State(state): State<Arc<AppState>>) -> Result<Json<Value>> {
    let uid = account(&state, &auth).await?;
    state.discord_pending.lock().await.flows.retain(|_, flow| flow.owner != uid);
    let uid = uid.to_string();
    if state.discord_links.get().map_err(file_trouble)?.links.contains_key(&uid) {
        state.discord_links.update(|links| links.links.remove(&uid)).map_err(file_trouble)?;
    }
    Ok(Json(answer(None)))
}

/* ---------------------------------------------------------------- the page after Discord */

/// The page's words, in the language the browser asks for first.
struct Words {
    lang: &'static str,
    title: &'static str,
    /// `{discord}` and `{wabi}` are the two names.
    whose: &'static str,
    by_itself: &'static str,
    careful: &'static str,
    done: &'static str,
    close: &'static str,
    not_connected: &'static str,
    gone: &'static str,
    refused: &'static str,
    trouble: &'static str,
    wait: &'static str,
    slow: &'static str,
}

const ENGLISH: Words = Words {
    lang: "en",
    title: "Back to Wabi",
    whose: "Discord account <b>{discord}</b> goes to the Wabi account <b>{wabi}</b>.",
    by_itself: "Wabi should pick this up by itself. If it doesn't, type this code into Wabi:",
    careful: "It works for a few minutes. Don't give it to anyone. If you didn't start this in Wabi, close this page.",
    done: "Discord connected",
    close: "You can close this tab.",
    not_connected: "Discord is not connected",
    gone: "This has run out or was used already. Start again in Wabi.",
    refused: "You said no at Discord. Nothing was saved.",
    trouble: "Discord didn't answer the way it should. Nothing was saved. Try again in Wabi.",
    wait: "One moment",
    slow: "Discord is slow today. This page looks again by itself.",
};
const SPANISH: Words = Words {
    lang: "es",
    title: "De vuelta a Wabi",
    whose: "La cuenta de Discord <b>{discord}</b> se conecta a la cuenta de Wabi <b>{wabi}</b>.",
    by_itself: "Wabi debería notarlo solo. Si no, escribe este código en Wabi:",
    careful: "Sirve durante unos minutos. No se lo des a nadie. Si no empezaste esto en Wabi, cierra esta página.",
    done: "Discord conectado",
    close: "Puedes cerrar esta pestaña.",
    not_connected: "Discord no está conectado",
    gone: "Esto ha caducado o ya se usó. Empieza de nuevo en Wabi.",
    refused: "Dijiste que no en Discord. No se guardó nada.",
    trouble: "Discord no respondió como debía. No se guardó nada. Inténtalo otra vez en Wabi.",
    wait: "Un momento",
    slow: "Discord va lento hoy. Esta página vuelve a mirar sola.",
};
const THAI: Words = Words {
    lang: "th",
    title: "กลับไปที่ Wabi",
    whose: "บัญชี Discord <b>{discord}</b> จะเชื่อมกับบัญชี Wabi <b>{wabi}</b>",
    by_itself: "Wabi ควรรับรู้ได้เอง ถ้าไม่ ให้พิมพ์รหัสนี้ใน Wabi:",
    careful: "ใช้ได้ไม่กี่นาที อย่าให้รหัสนี้กับใคร ถ้าคุณไม่ได้เริ่มจาก Wabi ให้ปิดหน้านี้",
    done: "เชื่อมต่อ Discord แล้ว",
    close: "ปิดแท็บนี้ได้เลย",
    not_connected: "ยังไม่ได้เชื่อมต่อ Discord",
    gone: "หมดเวลาหรือถูกใช้ไปแล้ว เริ่มใหม่ใน Wabi",
    refused: "คุณกดไม่อนุญาตที่ Discord ไม่มีอะไรถูกบันทึก",
    trouble: "Discord ตอบกลับไม่ถูกต้อง ไม่มีอะไรถูกบันทึก ลองใหม่ใน Wabi",
    wait: "รอสักครู่",
    slow: "วันนี้ Discord ตอบช้า หน้านี้จะดูใหม่ให้เอง",
};

impl Words {
    fn of(headers: &HeaderMap) -> &'static Self {
        let asked = headers.get(header::ACCEPT_LANGUAGE).and_then(|value| value.to_str().ok()).unwrap_or("");
        match asked.split([',', ';', '-']).next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "es" => &SPANISH,
            "th" => &THAI,
            _ => &ENGLISH,
        }
    }
}

fn html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// Hands the code to the Wabi tab in this browser that asked for it (`discord/discordReturn.ts`),
/// and shows it for the case that Wabi runs somewhere else. Ticket and code are ours, plain letters
/// and digits; the two names are other people's text and are escaped.
fn read_page(words: &Words, discord: &str, wabi: &str, ticket: &str, code: &str) -> Response {
    let whose = words.whose.replace("{discord}", &html(discord)).replace("{wabi}", &html(wabi));
    let (first, second) = code.split_at(4);
    page(
        words,
        words.title,
        &format!("<p>{whose}</p><p>{}</p><p><code>{first} {second}</code></p><p>{}</p>", words.by_itself, words.careful),
        &format!(
            "const wabi=new BroadcastChannel('wabi-discord');\
             wabi.onmessage=({{data}})=>{{if(data?.ticket==='{ticket}'&&data.done===true)document.getElementById('page').innerHTML='<h1>{}</h1><p>{}</p>';}};\
             wabi.postMessage({{ticket:'{ticket}',code:'{code}'}});",
            words.done, words.close
        ),
    )
}

/// `ticket` is empty when there is no waiting window to tell.
fn missed(words: &Words, ticket: &str, miss: Miss) -> Response {
    let (line, why) = match miss {
        Miss::Gone => (words.gone, "gone"),
        Miss::Refused => (words.refused, "refused"),
        Miss::Trouble => (words.trouble, "trouble"),
    };
    let script = if ticket.is_empty() { String::new() } else { format!("new BroadcastChannel('wabi-discord').postMessage({{ticket:'{ticket}',missed:'{why}'}});") };
    let mut response = page(words, words.not_connected, &format!("<p>{line}</p>"), &script);
    if miss == Miss::Gone {
        // Nobody let this caller in (`tests/authz_default_deny_contract.rs`), and the page says so too.
        *response.status_mut() = StatusCode::BAD_REQUEST;
    }
    response
}

fn page(words: &Words, title: &str, body: &str, script: &str) -> Response {
    let once = secret();
    let mut response = Html(format!(
        "<!doctype html><html lang={}><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>{title}</title>\
<style>body{{max-width:34rem;margin:12vh auto;padding:0 20px;font:16px/1.6 system-ui,sans-serif;color-scheme:light dark}}\
code{{display:block;padding:14px;border:1px solid;border-radius:8px;text-align:center;font-size:1.7rem;letter-spacing:.12em;user-select:all}}</style>\
<main id=page><h1>{title}</h1>{body}</main><script nonce='{once}'>{script}</script></html>",
        words.lang
    ))
    .into_response();
    let policy = format!("default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-{once}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&policy).expect("our own policy is plain text"));
    response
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
        let link = read_account(&json!({
            "id": "1047291038472619999",
            "username": "mira",
            "global_name": "Mira",
            "avatar": "8f3c4b6b2c1d4e5f60718293a4b5c6d7",
            "email": "must-not-be-stored@example.test",
            "locale": "en-US"
        }))
        .expect("an account");
        assert_eq!((link.discord_user_id.as_str(), link.username.as_str(), link.global_name.as_deref()), ("1047291038472619999", "mira", Some("Mira")));
        assert_eq!(link.avatar_url.as_deref(), Some("https://cdn.discordapp.com/avatars/1047291038472619999/8f3c4b6b2c1d4e5f60718293a4b5c6d7.webp?size=128"));
        let record = serde_json::to_string(&link).unwrap();
        assert!(!record.contains("must-not-be-stored") && !record.contains("en-US"));
    }

    #[test]
    fn a_broken_account_answer_is_refused_rather_than_half_saved() {
        for body in [
            json!({ "id": "not-a-snowflake", "username": "mira" }),
            json!({ "id": "1047291038472619999" }),
            json!({ "id": "1047291038472619999", "username": "   " }),
        ] {
            assert!(read_account(&body).is_none(), "{body}");
        }
    }

    #[test]
    fn the_server_list_keeps_the_servers_that_can_be_one_and_drops_the_rest() {
        let guilds = read_guilds(&json!([
            { "id": "1047291038472619000", "name": "AI Game Jam", "icon": null, "owner": false, "permissions": "104324673", "approximate_member_count": 3268, "features": ["COMMUNITY"] },
            { "id": "", "name": "Broken" },
            { "id": "1047291038472619000", "name": "The same one again" },
            { "id": "1047291038472619001", "name": "  Friends\u{202e}  ", "icon": "a_8f3c4b6b2c1d4e5f60718293a4b5c6d7", "banner": "8f3c4b6b2c1d4e5f60718293a4b5c6d7", "owner": true }
        ]))
        .unwrap();
        assert_eq!(guilds.iter().map(|guild| guild.name.as_str()).collect::<Vec<_>>(), ["AI Game Jam", "Friends"]);
        assert_eq!((guilds[0].members, guilds[0].permissions.as_deref()), (Some(3268), Some("104324673")));
        assert!(guilds[1].owner);
        assert_eq!(guilds[1].icon_url.as_deref(), Some("https://cdn.discordapp.com/icons/1047291038472619001/a_8f3c4b6b2c1d4e5f60718293a4b5c6d7.webp?size=128"));
        assert_eq!(guilds[1].banner_url.as_deref(), Some("https://cdn.discordapp.com/banners/1047291038472619001/8f3c4b6b2c1d4e5f60718293a4b5c6d7.webp?size=1024"));
        let many: Vec<Value> = (1..=(MAX_GUILDS + 50)).map(|n| json!({ "id": format!("10472910384726{n:03}"), "name": format!("S{n}") })).collect();
        assert_eq!(read_guilds(&Value::Array(many)).unwrap().len(), MAX_GUILDS);
        // Something else than a list is a failed answer, not "no servers".
        assert!(read_guilds(&json!({ "message": "401: Unauthorized" })).is_none());
    }

    #[test]
    fn a_return_may_carry_fields_of_discords_own_and_none_of_ours_twice() {
        let fields = callback_fields("code=abc&state=deadbeef&iss=https%3A%2F%2Fdiscord.com&later=1").expect("fields");
        assert_eq!((fields["code"].as_str(), fields["state"].as_str(), fields["iss"].as_str()), ("abc", "deadbeef", DISCORD));
        assert_eq!(fields.len(), 3);
        for bad in ["code=abc&code=def&state=x".to_string(), "code=abc&state=x%00".into(), format!("code={}", "c".repeat(1025)), format!("x={}", "c".repeat(9000))] {
            assert!(callback_fields(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn discord_may_come_back_to_https_or_to_an_address_at_home() {
        for good in ["https://wabi.example/api/discord/link/callback", "http://localhost:3000/x", "http://127.0.0.1/x", "http://192.168.1.20:3000/x", "http://100.64.0.1/x", "http://100.127.255.254:3000/x", "http://[::1]:3000/x", "http://attic.local/x", "http://attic:3000/x"] {
            assert!(redirect_allowed(good), "{good}");
        }
        for bad in ["http://wabi.example/x", "http://8.8.8.8/x", "http://100.63.255.255/x", "http://100.128.0.1/x", "http://192.168.1.20.evil.example/x", "https://u:p@wabi.example/x", "https://wabi.example/x?a=1", "https://wabi.example/x#a", "ftp://attic.local/x", "", "wabi.example"] {
            assert!(!redirect_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn a_stand_in_for_discord_is_only_ever_on_this_computer() {
        assert_eq!(stand_in("http://127.0.0.1:4555").as_deref(), Some("http://127.0.0.1:4555"));
        for bad in ["https://evil.example", "http://evil.example", "http://127.0.0.1.evil.example", "http://localhost:4555", "http://192.168.1.2:4555", "http://u:p@127.0.0.1:4555", "http://127.0.0.1:4555/path", "http://127.0.0.1:4555/?a", ""] {
            assert!(stand_in(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn a_code_is_easy_to_type_and_forgives_how() {
        let code = short_code();
        assert_eq!(code.len(), 8);
        assert!(!code.contains(['0', 'O', '1', 'I']));
        let (first, second) = code.split_at(4);
        assert_eq!(typed_code(&format!(" {}-{} ", first.to_lowercase(), second)), code);
        assert_ne!(short_code(), code);
    }

    #[test]
    fn one_account_may_try_a_few_times_a_minute_and_an_old_attempt_ends() {
        let mut pending = Pending::default();
        for _ in 0..4 {
            pending.admit(7, "start", 4).expect("within the limit");
        }
        assert!(pending.admit(7, "start", 4).is_err());
        pending.admit(8, "start", 4).expect("their own allowance");
        let flow = |expires| Flow { owner: 7, owner_name: "mira".into(), expires, proof: digest("p"), verifier: "v".into(), asks: 0, stage: Stage::Waiting };
        pending.flows.insert("old".into(), flow(Instant::now()));
        pending.flows.insert("new".into(), flow(Instant::now() + FLOW_TTL));
        pending.prune();
        assert_eq!(pending.flows.keys().collect::<Vec<_>>(), ["new"]);
    }

    #[test]
    fn a_form_body_escapes_what_cannot_be_sent_as_it_is() {
        assert_eq!(form_body(&[("code", "a b&c=d"), ("grant_type", "authorization_code")]), "code=a+b%26c%3Dd&grant_type=authorization_code");
    }

    #[tokio::test]
    async fn the_page_after_discord_runs_one_script_and_escapes_other_peoples_names() {
        for words in [&ENGLISH, &SPANISH, &THAI] {
            let response = read_page(words, "<img src=x onerror=alert(1)>", "o'brien", "ticket", "ABCD2345");
            assert!(response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().starts_with("default-src 'none'"));
            let page = String::from_utf8(axum::body::to_bytes(response.into_body(), 65536).await.unwrap().to_vec()).unwrap();
            assert_eq!(page.matches("<script").count(), 1);
            assert!(page.contains("<code>ABCD 2345</code>") && page.contains("&lt;img") && page.contains("o&#39;brien"), "{page}");
            assert!(!page.contains("<img") && !page.contains("{discord}") && !page.contains("{{"), "{page}");
            // The three words the script writes stand between single quotes.
            assert!(!words.done.contains('\'') && !words.close.contains('\''));
        }
    }

    #[test]
    fn the_page_speaks_the_browsers_first_language() {
        let of = |asked: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_str(asked).unwrap());
            Words::of(&headers).lang
        };
        assert_eq!([of("th-TH,th;q=0.9,en;q=0.8"), of("es"), of("de-DE,es;q=0.5"), of("")], ["th", "es", "en", "en"]);
        assert_eq!(Words::of(&HeaderMap::new()).lang, "en");
    }
}
