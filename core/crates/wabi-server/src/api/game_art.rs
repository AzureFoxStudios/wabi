//! Finding a game by its name, and the pictures of games.
//!
//! The names and pictures come from Steam's store, which wants no account and no key. Steam sees this
//! server and the words that were looked for, not who typed them. A picture is fetched once, kept in
//! `<data>/game-art` and sent from here, so nobody's browser asks Steam for one.
//!
//! **Looking at a profile asks Steam nothing.** A picture that is not here yet is fetched only for
//! somebody who was just offered that game, or who has it on their own board or page. Everybody else gets
//! 404, and the app draws a cover. The folder is a cache: it can be deleted at any time.
//!
//! Valve does not document these store methods. An answer that does not look as expected counts as none,
//! and a game can always be added by its name alone.

use std::{
    collections::HashMap,
    path::{Path as FilePath, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{Mutex, Semaphore};

use super::{
    games::{account, app_id, text},
    steam::SharedHttpClient,
};
use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    state::AppState,
};

const SEARCH: &str = "https://api.steampowered.com/IStoreQueryService/SearchSuggestions/v1/";
const ITEMS: &str = "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/";
const COVERS: &str = "https://shared.steamstatic.com/store_item_assets/";
const ICONS: &str = "https://shared.steamstatic.com/community_assets/images/apps/";

const MAX_ANSWER: usize = 1024 * 1024;
const MAX_PICTURE: usize = 768 * 1024;
/// All kept pictures together. The oldest go first.
const MAX_KEPT: u64 = 256 * 1024 * 1024;
/// How long a search, and what the store said about a game, stands.
const FRESH: Duration = Duration::from_secs(6 * 3600);
const MAX_REMEMBERED: usize = 4000;
/// A server without internet must not let every search wait for the same answer. After a connection that
/// failed, nobody tries again for this long.
const AWAY: Duration = Duration::from_secs(20);
const RESULTS: usize = 8;
/// "Adult Only Sexual Content" and "Frequent Nudity or Sexual Content" in Steam's list. Games with one of
/// these are not offered and their covers not fetched; their names can still be typed in.
const NOT_OFFERED: [u64; 2] = [3, 4];

/// What the store says about a game that may be offered.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct StoreGame {
    pub id: u32,
    pub title: String,
    /// Below `COVERS`.
    cover: Option<String>,
}

#[derive(Default)]
struct Memory {
    searches: HashMap<String, (Instant, Vec<StoreGame>)>,
    /// None: the store does not have it, or it is not one to offer.
    games: HashMap<u32, (Instant, Option<StoreGame>)>,
    /// Who was just offered which picture, by its name in the folder.
    offered: HashMap<(u64, String), Instant>,
    /// Pictures that Steam did not have.
    missing: HashMap<String, Instant>,
    limits: HashMap<(u64, &'static str), (Instant, u32)>,
}

impl Memory {
    fn prune(&mut self) {
        self.searches.retain(|_, (at, _)| at.elapsed() < FRESH);
        self.games.retain(|_, (at, _)| at.elapsed() < FRESH);
        self.offered.retain(|_, at| at.elapsed() < FRESH);
        self.missing.retain(|_, at| at.elapsed() < FRESH);
        self.limits.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(60));
        // More than this is somebody trying things; forgetting only costs another question.
        if self.searches.len() > MAX_REMEMBERED { self.searches.clear(); }
        if self.games.len() > 4 * MAX_REMEMBERED { self.games.clear(); }
        if self.offered.len() > 8 * MAX_REMEMBERED { self.offered.clear(); }
        if self.missing.len() > MAX_REMEMBERED { self.missing.clear(); }
    }

    fn offers(&self, uid: u64, name: &str) -> bool {
        self.offered.get(&(uid, name.to_owned())).is_some_and(|at| at.elapsed() < FRESH)
    }

    /// Requests to Steam in one minute: by one person, and by the whole server.
    fn admit(&mut self, uid: u64, what: &'static str, each: u32, all: u32) -> Result<()> {
        self.prune();
        for (who, max) in [(uid, each), (0, all)] {
            if self.limits.get(&(who, what)).is_some_and(|(_, count)| *count >= max) {
                return Err(AppError::TooManyRequests("That was a lot at once. Wait a minute and try again.".into()));
            }
        }
        for who in [uid, 0] {
            self.limits.entry((who, what)).or_insert((Instant::now(), 0)).1 += 1;
        }
        Ok(())
    }
}

/// Stands in for Steam in the tests: an answer for each start of an address, and what was asked.
#[derive(Default)]
struct Canned {
    answers: Vec<(String, u16, Vec<u8>)>,
    asked: Vec<String>,
}

pub struct GameArt {
    http: SharedHttpClient,
    folder: PathBuf,
    memory: Mutex<Memory>,
    fetching: Semaphore,
    written: AtomicU32,
    /// When Steam could not be reached last.
    unreachable: std::sync::Mutex<Option<Instant>>,
    canned: std::sync::Mutex<Option<Canned>>,
}

impl GameArt {
    pub fn new(http: SharedHttpClient, data_dir: &str) -> Self {
        Self {
            http,
            folder: FilePath::new(data_dir).join("game-art"),
            memory: Mutex::default(),
            fetching: Semaphore::new(6),
            written: AtomicU32::new(0),
            unreachable: std::sync::Mutex::default(),
            canned: std::sync::Mutex::default(),
        }
    }

    #[doc(hidden)]
    pub fn answer_for_tests(&self, answers: Vec<(String, u16, Vec<u8>)>) {
        *self.canned.lock().unwrap() = Some(Canned { answers, asked: Vec::new() });
    }

    #[doc(hidden)]
    pub fn asked_for_tests(&self) -> Vec<String> {
        self.canned.lock().unwrap().as_mut().map(|canned| std::mem::take(&mut canned.asked)).unwrap_or_default()
    }

    /// Status and body, or None when Steam did not answer or sent more than `max`. The error stays
    /// here on purpose: it can hold the address, and an address can hold the server's Steam key.
    pub(crate) async fn get(&self, url: reqwest::Url, max: usize) -> Option<(u16, Vec<u8>)> {
        if let Some(canned) = self.canned.lock().unwrap().as_mut() {
            canned.asked.push(url.as_str().to_owned());
            return canned.answers.iter().find(|(start, ..)| url.as_str().starts_with(start.as_str()))
                .map(|(_, status, body)| (*status, body.clone()));
        }
        if self.unreachable.lock().unwrap().is_some_and(|at| at.elapsed() < AWAY) { return None; }
        let mut response = match self.http.get(url).timeout(Duration::from_secs(6)).send().await {
            Ok(response) => response,
            Err(error) => {
                if error.is_connect() { *self.unreachable.lock().unwrap() = Some(Instant::now()); }
                return None;
            }
        };
        let status = response.status().as_u16();
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if chunk.len() > max.saturating_sub(body.len()) { return None; }
            body.extend_from_slice(&chunk);
        }
        Some((status, body))
    }

    pub(crate) async fn json(&self, url: reqwest::Url) -> Option<Value> {
        match self.get(url, MAX_ANSWER).await? {
            (200, body) => serde_json::from_slice(&body).ok(),
            _ => None,
        }
    }

    /// Lets this person have these pictures fetched, because the app is about to show them.
    pub(crate) async fn offer(&self, uid: u64, pictures: impl IntoIterator<Item = String>) {
        let mut memory = self.memory.lock().await;
        memory.prune();
        memory.offered.extend(pictures.into_iter().map(|name| ((uid, name), Instant::now())));
    }

    /// Games whose title has the words, best first. None when Steam does not answer.
    async fn search(&self, uid: u64, words: &str) -> Result<Option<Vec<StoreGame>>> {
        let words = words.to_lowercase();
        {
            let mut memory = self.memory.lock().await;
            if let Some((at, found)) = memory.searches.get(&words) {
                if at.elapsed() < FRESH { return Ok(Some(found.clone())); }
            }
            memory.admit(uid, "search", 60, 300)?;
        }
        let input = json!({
            // Soundtracks and add-ons come along, so ask for more than are shown.
            "search_term": words, "max_results": 3 * RESULTS, "context": { "language": "english", "country_code": "US" },
            "data_request": { "include_assets": true, "include_basic_info": true },
        });
        let Some(answer) = self.json(with_input(SEARCH, &input)).await else { return Ok(None) };
        let mut found: Vec<_> = store_games(&answer).into_iter().filter_map(|(_, game)| game).collect();
        let wanted = plain(&words);
        found.sort_by_key(|game| {
            let title = plain(&game.title);
            (title != wanted, !title.starts_with(&wanted))
        });
        found.truncate(RESULTS);
        let mut memory = self.memory.lock().await;
        for game in &found {
            memory.games.insert(game.id, (Instant::now(), Some(game.clone())));
        }
        memory.searches.insert(words, (Instant::now(), found.clone()));
        Ok(Some(found))
    }

    /// What the store says about these games; only the ones that may be offered come back, in this order.
    pub(crate) async fn games(&self, ids: &[u32]) -> Vec<StoreGame> {
        let unknown: Vec<u32> = {
            let memory = self.memory.lock().await;
            ids.iter().copied().filter(|id| !memory.games.get(id).is_some_and(|(at, _)| at.elapsed() < FRESH)).collect()
        };
        for some in unknown.chunks(50) {
            let input = json!({
                "ids": some.iter().map(|id| json!({ "appid": id })).collect::<Vec<_>>(),
                "context": { "language": "english", "country_code": "US" },
                "data_request": { "include_assets": true, "include_basic_info": true },
            });
            let Some(answer) = self.json(with_input(ITEMS, &input)).await else { continue };
            let mut said: HashMap<u32, Option<StoreGame>> = store_games(&answer).into_iter().collect();
            let mut memory = self.memory.lock().await;
            for id in some {
                memory.games.insert(*id, (Instant::now(), said.remove(id).flatten()));
            }
        }
        let memory = self.memory.lock().await;
        ids.iter().filter_map(|id| memory.games.get(id).and_then(|(_, game)| game.clone())).collect()
    }

    async fn kept(&self, name: &str) -> Option<Vec<u8>> {
        tokio::fs::read(self.folder.join(name)).await.ok().filter(|bytes| picture_type(bytes).is_some())
    }

    async fn fetch(&self, uid: u64, name: &str, url: String) -> Result<Option<Vec<u8>>> {
        let Ok(url) = reqwest::Url::parse(&url) else { return Ok(None) };
        let _turn = self.fetching.acquire().await.map_err(|_| AppError::Internal("Game pictures are closed".into()))?;
        // Somebody else may have fetched it while this one waited.
        if let Some(bytes) = self.kept(name).await { return Ok(Some(bytes)); }
        self.memory.lock().await.admit(uid, "picture", 240, 900)?;
        let Some((status, bytes)) = self.get(url, MAX_PICTURE).await else { return Ok(None) };
        if status != 200 || picture_type(&bytes).is_none() {
            self.memory.lock().await.missing.insert(name.to_owned(), Instant::now());
            return Ok(None);
        }
        if let Err(error) = self.keep(name, &bytes).await {
            tracing::warn!(%error, "a game picture could not be kept; it is fetched again next time");
        }
        Ok(Some(bytes))
    }

    async fn keep(&self, name: &str, bytes: &[u8]) -> std::io::Result<()> {
        tokio::fs::create_dir_all(&self.folder).await?;
        let half = self.folder.join(format!("{}.part", uuid::Uuid::new_v4().simple()));
        tokio::fs::write(&half, bytes).await?;
        if let Err(error) = tokio::fs::rename(&half, self.folder.join(name)).await {
            let _ = tokio::fs::remove_file(&half).await;
            return Err(error);
        }
        if self.written.fetch_add(1, Ordering::Relaxed) % 64 == 0 {
            let folder = self.folder.clone();
            let _ = tokio::task::spawn_blocking(move || make_room(&folder, MAX_KEPT)).await;
        }
        Ok(())
    }
}

/// Takes out the oldest files until the rest is no more than `max` bytes.
fn make_room(folder: &FilePath, max: u64) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    let mut files: Vec<_> = entries.flatten().filter_map(|entry| {
        let about = entry.metadata().ok().filter(std::fs::Metadata::is_file)?;
        Some((about.modified().ok()?, about.len(), entry.path()))
    }).collect();
    files.sort();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total <= max { break; }
        if std::fs::remove_file(path).is_ok() { total -= size; }
    }
}

pub(crate) fn with_input(base: &str, input: &Value) -> reqwest::Url {
    let mut url = reqwest::Url::parse(base).expect("constant address");
    url.query_pairs_mut().append_pair("input_json", &input.to_string());
    url
}

/// Letters and digits only, for comparing titles.
fn plain(title: &str) -> String {
    title.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// The games of a store answer. None in the second place: known, but not one to offer.
fn store_games(answer: &Value) -> Vec<(u32, Option<StoreGame>)> {
    let items = answer["response"]["store_items"].as_array().map(Vec::as_slice).unwrap_or_default();
    items.iter().filter_map(|item| {
        let id = item["appid"].as_u64().and_then(|id| u32::try_from(id).ok()).filter(|id| *id > 0)?;
        Some((id, store_game(id, item)))
    }).collect()
}

fn store_game(id: u32, item: &Value) -> Option<StoreGame> {
    let title = item["name"].as_str().map(str::trim).filter(|title| text(title, 120, true) && !title.contains(['\n', '\t']))?;
    // Type 0 is a game; soundtracks, add-ons and tools have other numbers.
    if item["type"].as_u64() != Some(0) || item["visible"] != true { return None; }
    let warned = item["content_descriptorids"].as_array().map(Vec::as_slice).unwrap_or_default();
    if warned.iter().any(|warning| warning.as_u64().is_none_or(|warning| NOT_OFFERED.contains(&warning))) { return None; }
    let assets = &item["assets"];
    let cover = ["library_capsule", "header"].iter().find_map(|kind| cover_path(id, assets["asset_url_format"].as_str()?, assets[kind].as_str()?));
    Some(StoreGame { id, title: title.to_owned(), cover })
}

/// `steam/apps/570/${FILENAME}?t=123` and `3840…/library_capsule.jpg` together, and nothing else.
fn cover_path(id: u32, format: &str, file: &str) -> Option<String> {
    let version = format.strip_prefix(&format!("steam/apps/{id}/${{FILENAME}}"))?;
    let version_ok = version.is_empty() || version.strip_prefix("?t=").is_some_and(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()));
    let file_ok = file.len() <= 160 && file.split('/').count() <= 3
        && file.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
        && [".jpg", ".png", ".webp"].iter().any(|end| file.ends_with(end));
    (version_ok && file_ok).then(|| format!("steam/apps/{id}/{file}{version}"))
}

/// The name Steam gives an achievement picture: a hash and `.jpg`.
pub(crate) fn is_icon(file: &str) -> bool {
    file.strip_suffix(".jpg").is_some_and(|hash| hash.len() == 40 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

pub(crate) fn icon_name(app: u32, file: &str) -> String {
    format!("icon-{app}-{file}")
}

pub(crate) fn cover_name(app: u32) -> String {
    format!("cover-{app}")
}

/// By its first bytes, whatever the sender calls it.
fn picture_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn picture(bytes: Option<Vec<u8>>) -> Result<Response> {
    let bytes = bytes.ok_or_else(|| AppError::NotFound("There is no picture of this here".into()))?;
    let kind = picture_type(&bytes).ok_or_else(|| AppError::Internal("A kept game picture is damaged".into()))?;
    let mut response = bytes.into_response();
    for (name, value) in super::upload::upload_response_headers() { response.headers_mut().insert(name, value); }
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    // Only for the browser of the person who is signed in.
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=604800"));
    Ok(response)
}

/// On unless somebody switched it off: Settings › Add-ons, or `WABI_GAME_SEARCH_ENABLED=0`.
pub async fn enabled_for(state: &AppState) -> bool {
    state.addon_enabled("game-search", Some("WABI_GAME_SEARCH_ENABLED"), true).await
}

#[derive(Deserialize)]
pub(super) struct Words {
    #[serde(default)]
    q: String,
}

/// `GET /api/games/search?q=`: games with these words in their title. `failed`: Steam did not answer.
pub(super) async fn search(auth: AuthUser, State(state): State<Arc<AppState>>, Query(words): Query<Words>) -> Result<Json<Value>> {
    let uid = account(&state, &auth).await?;
    if !enabled_for(&state).await {
        return Ok(Json(json!({ "enabled": false, "games": [] })));
    }
    let words = words.q.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.chars().count() < 2 || !text(&words, 60, true) {
        return Ok(Json(json!({ "enabled": true, "games": [] })));
    }
    let found = state.game_art.search(uid, &words).await?;
    state.game_art.offer(uid, found.iter().flatten().map(|game| cover_name(game.id))).await;
    Ok(Json(match found {
        Some(found) => json!({ "enabled": true, "games": found.iter().map(|game| json!({ "key": format!("steam:{}", game.id), "title": game.title })).collect::<Vec<_>>() }),
        None => json!({ "enabled": true, "games": [], "failed": true }),
    }))
}

/// `GET /api/games/cover/{app}`
pub(super) async fn cover(auth: AuthUser, State(state): State<Arc<AppState>>, Path(app): Path<String>) -> Result<Response> {
    let uid = account(&state, &auth).await?;
    let app = app_id(&app).ok_or_else(|| AppError::NotFound("There is no such game".into()))?;
    let (art, name) = (&state.game_art, cover_name(app));
    if let Some(bytes) = art.kept(&name).await { return picture(Some(bytes)); }
    let (offered, missing) = {
        let memory = art.memory.lock().await;
        (memory.offers(uid, &name), memory.missing.contains_key(&name))
    };
    let key = format!("steam:{app}");
    if missing || !enabled_for(&state).await || !(offered || state.wdb.get_game_profile(uid)?.entries.iter().any(|game| game.key == key)) {
        return picture(None);
    }
    let Some(path) = art.games(&[app]).await.pop().and_then(|game| game.cover) else { return picture(None) };
    picture(art.fetch(uid, &name, format!("{COVERS}{path}")).await?)
}

/// `GET /api/games/achievement/{app}/{file}`: the picture of one achievement.
pub(super) async fn icon(auth: AuthUser, State(state): State<Arc<AppState>>, Path((app, file)): Path<(String, String)>) -> Result<Response> {
    let uid = account(&state, &auth).await?;
    let app = app_id(&app).filter(|_| is_icon(&file)).ok_or_else(|| AppError::NotFound("There is no such achievement".into()))?;
    let (art, name) = (&state.game_art, icon_name(app, &file));
    if let Some(bytes) = art.kept(&name).await { return picture(Some(bytes)); }
    let (offered, missing) = {
        let memory = art.memory.lock().await;
        (memory.offers(uid, &name), memory.missing.contains_key(&name))
    };
    if missing || !enabled_for(&state).await || !(offered || super::profile_page::shows_icon(&state, uid, app, &file).await?) {
        return picture(None);
    }
    picture(art.fetch(uid, &name, format!("{ICONS}{app}/{file}")).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cut from real answers of 28 December 2026.
    fn answer() -> Value {
        json!({ "response": { "store_items": [
            { "appid": 2379780, "type": 0, "visible": true, "name": "Balatro", "assets": {
                "asset_url_format": "steam/apps/2379780/${FILENAME}?t=1790693638", "header": "7a85430784e4d613cdb0547414d8cf16ffa45747/header.jpg", "library_capsule": "library_600x900.jpg" } },
            { "appid": 2834460, "type": 11, "visible": true, "name": "Balatro Soundtrack", "assets": { "asset_url_format": "steam/apps/2834460/${FILENAME}", "library_capsule": "portrait.png" } },
            { "appid": 570, "type": 0, "visible": true, "name": "Dota 2", "assets": {
                "asset_url_format": "steam/apps/570/${FILENAME}?t=1796860592", "library_capsule": "3840dc9a0398f9e8224be14d7c320bb53e22d169/library_capsule.jpg" } },
            { "appid": 1245620, "type": 0, "visible": true, "name": "ELDEN RING", "content_descriptorids": [2, 5] },
            { "appid": 3859670, "type": 0, "visible": true, "name": "An adult game", "content_descriptorids": [1, 3, 4, 5] },
            { "id": 999999999, "success": 15, "visible": false }
        ] } })
    }

    #[test]
    fn only_games_that_may_be_offered_are_read() {
        let games = store_games(&answer());
        let read: Vec<_> = games.iter().map(|(id, game)| (*id, game.as_ref().map(|game| (game.title.as_str(), game.cover.as_deref())))).collect();
        assert_eq!(read, [
            (2379780, Some(("Balatro", Some("steam/apps/2379780/library_600x900.jpg?t=1790693638")))),
            (2834460, None),
            (570, Some(("Dota 2", Some("steam/apps/570/3840dc9a0398f9e8224be14d7c320bb53e22d169/library_capsule.jpg?t=1796860592")))),
            (1245620, Some(("ELDEN RING", None))),
            (3859670, None),
        ]);
        for odd in [json!({}), json!([]), json!({ "response": { "store_items": "x" } }), json!({ "response": { "store_items": [{ "appid": -1 }, 7] } })] {
            assert!(store_games(&odd).is_empty(), "{odd}");
        }
    }

    #[test]
    fn a_cover_path_stays_in_the_folder_of_its_game() {
        let format = "steam/apps/570/${FILENAME}?t=1";
        for file in ["../571/a.jpg", "a/../b.jpg", "/a.jpg", "a//b.jpg", ".a.jpg", "a.svg", "a.jpg?x=1", "a.jpg#", "https://x.example/a.jpg", "a b.jpg", "a/b/c/d.jpg", ""] {
            assert_eq!(cover_path(570, format, file), None, "{file}");
        }
        for format in ["steam/apps/571/${FILENAME}", "https://x.example/${FILENAME}", "steam/apps/570/x${FILENAME}", "steam/apps/570/${FILENAME}?t=1&u=2", "steam/apps/570/${FILENAME}?t="] {
            assert_eq!(cover_path(570, format, "a.jpg"), None, "{format}");
        }
        assert_eq!(cover_path(570, "steam/apps/570/${FILENAME}", "a.jpg").as_deref(), Some("steam/apps/570/a.jpg"));
    }

    #[test]
    fn a_picture_is_known_by_its_first_bytes() {
        assert_eq!(picture_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(picture_type(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        for bytes in [&b"<svg xmlns="[..], b"<html>", b"GIF89a", b"", b"RIFF"] { assert_eq!(picture_type(bytes), None); }
        assert!(is_icon("8cddd631acb7f6438c486c05311743c81bb6c87c.jpg"));
        for file in ["8cddd631.jpg", "8CDDD631ACB7F6438C486C05311743C81BB6C87C.jpg", "../../../../../../../../../../../../../x.jpg", ""] { assert!(!is_icon(file), "{file}"); }
    }

    #[test]
    fn the_oldest_pictures_make_room() {
        let dir = tempfile::tempdir().unwrap();
        for (at, name) in ["old", "middle", "new"].iter().enumerate() {
            let file = std::fs::File::create(dir.path().join(name)).unwrap();
            file.set_len(100).unwrap();
            file.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1000 * (at as u64 + 1))).unwrap();
        }
        make_room(dir.path(), 200);
        assert!(!dir.path().join("old").exists());
        assert!(dir.path().join("middle").exists() && dir.path().join("new").exists());
        make_room(&dir.path().join("not there"), 0);
    }

    #[test]
    fn one_person_cannot_use_up_the_minute_of_everybody() {
        let mut memory = Memory::default();
        assert!((0..3).all(|_| memory.admit(1, "x", 3, 5).is_ok()));
        assert!(memory.admit(1, "x", 3, 5).is_err());
        assert!((0..2).all(|_| memory.admit(2, "x", 3, 5).is_ok()), "a refused request does not count");
        assert!(memory.admit(3, "x", 3, 5).is_err());
    }
}
