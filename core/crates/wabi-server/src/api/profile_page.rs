//! The page somebody makes of their profile: a look, a frame around the picture, stickers and a few
//! blocks of their own.
//!
//! It lies in the `page` slot of `profile_media`, inside the account's layout JSON. That slot is the
//! server's own (`PUT /layout` cannot write it), it goes when the account goes, and the search for where
//! an upload is used sees the pictures in it. It is written over the socket (`update-profile`,
//! `profilePage`) and read here, one page at a time; the member list only carries `hint`.
//!
//! **What it may hold is a closed list:** ids, short text, web links and pictures uploaded to this
//! server. No CSS, no HTML, and no picture from another host, because whoever serves a picture learns who
//! looked at it. For the same reason nothing here counts or records a visit.
//!
//! A stored page is checked again when it is read. One that does not pass is not shown, and is left as it
//! is: a newer server may have written it.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use wabidb::engine::wabi_store::WabiStore;

use super::achievements::{Achievement, Prover};
use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    state::AppState,
};

const VERSION: u8 = 1;
const MAX_BYTES: usize = 16 * 1024;
const MAX_BLOCKS: usize = 12;
const MAX_STICKERS: usize = 8;
const MAX_LIST: usize = 8;
const MAX_ROWS: usize = 6;
const MAX_PICTURES: usize = 6;
const MAX_ACHIEVEMENTS: usize = 12;

/// What somebody may say about how they play, and about how they like to be greeted. Words the app
/// translates; nothing here is enforced.
const PLAY: &[&str] = &[
    "relaxed", "competitive", "coop", "newcomers", "learning", "voice", "text", "short", "long", "crossplay",
];
const HELLO: &[&str] = &["anytime", "message_first", "ask_first", "slow", "shy", "topics"];

pub(crate) const GUESTS_REFUSED: &str = "profile page: guests cannot have one; make an account first";
const CHANGED_ELSEWHERE: &str = "profile page: it was changed somewhere else; load it again before you save";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Frame {
    #[default]
    None,
    Ring,
    Polaroid,
    Tape,
    Stamp,
    Petals,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum BlockKind {
    About,
    Now,
    Top,
    Links,
    Pictures,
    Quote,
    Hello,
    Play,
    Games,
    Badges,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Doing {
    Playing,
    Listening,
    Watching,
    Reading,
    Making,
    Learning,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    doing: Doing,
    text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Link {
    #[serde(default)]
    label: String,
    url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Picture {
    url: String,
    #[serde(default)]
    alt: String,
}

/// One block. A field that its kind does not use must be empty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Block {
    #[serde(rename = "type")]
    kind: BlockKind,
    /// Stands in the narrow column.
    #[serde(default)]
    side: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    by: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rows: Vec<Row>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    items: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    links: Vec<Link>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pictures: Vec<Picture>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    styles: Vec<String>,
    /// Of the block `badges`. The badges that the server gave somebody stand there too; they are not stored here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    achievements: Vec<Achievement>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct ProfilePage {
    v: u8,
    /// Changes with every save. It says which version somebody has, not when it was made.
    rev: String,
    /// Id of the theme the profile wears; empty for the reader's own.
    look: String,
    frame: Frame,
    headline: String,
    pronouns: String,
    stickers: Vec<String>,
    /// Where the stickers fall.
    scatter: u32,
    blocks: Vec<Block>,
}

type Checked<T> = std::result::Result<T, String>;

fn text(value: &mut String, what: &str, max: usize, lines: bool) -> Checked<()> {
    let trimmed = value.trim();
    if trimmed.chars().count() > max {
        return Err(format!("profile page: {what} can be at most {max} characters"));
    }
    if trimmed.chars().any(|c| c.is_control() && !(lines && (c == '\n' || c == '\t'))) {
        return Err(format!("profile page: {what} contains a character that cannot be shown"));
    }
    *value = trimmed.to_owned();
    Ok(())
}

fn needed(value: &mut String, what: &str, max: usize) -> Checked<()> {
    text(value, what, max, false)?;
    if value.is_empty() {
        return Err(format!("profile page: {what} is empty"));
    }
    Ok(())
}

fn at_most(len: usize, max: usize, what: &str) -> Checked<()> {
    if len > max {
        return Err(format!("profile page: at most {max} {what}"));
    }
    Ok(())
}

fn is_look(id: &str) -> bool {
    id.len() <= 32 && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn is_sticker(text: &str) -> bool {
    let flag = |text: &str| {
        text.chars().count() == 2 && text.chars().all(|c| ('\u{1F1E6}'..='\u{1F1FF}').contains(&c))
    };
    !text.is_empty()
        && text.len() <= 48
        && (flag(text) || super::user::emoji_sequences().find(text).is_some_and(|found| found.as_str() == text))
}

fn link(url: &str) -> Checked<String> {
    // Without the signed part of a file address: that is a key.
    let plain = crate::upload_uses::plain_upload_path(url.trim());
    let parsed = reqwest::Url::parse(&plain).ok().filter(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    });
    match parsed.map(String::from) {
        Some(url) if url.len() <= 500 => Ok(url),
        _ => Err("profile page: a link must be a web address that starts with https://".into()),
    }
}

fn picture(url: &str) -> Checked<String> {
    let url = super::user::profile_image_url(&json!(url), "picture")?;
    // `plain_upload_path` has taken the signature off, so what is left names one file.
    if crate::upload_uses::upload_name(&url).is_some_and(|name| url == format!("/uploads/{name}")) {
        Ok(url)
    } else {
        Err("profile page: a picture must be uploaded to this server".into())
    }
}

impl Block {
    fn check(&mut self) -> Checked<()> {
        use BlockKind::*;
        text(&mut self.title, "a title", 40, false)?;
        let (max, lines) = match self.kind {
            About => (1500, true),
            Quote | Play | Hello => (280, true),
            _ => (0, false),
        };
        text(&mut self.text, "a text", max, lines)?;
        text(&mut self.by, "a name under a quote", if self.kind == Quote { 60 } else { 0 }, false)?;
        let only = |kind: &[BlockKind], max: usize| if kind.contains(&self.kind) { max } else { 0 };
        at_most(self.rows.len(), only(&[Now], MAX_ROWS), "lines in this block")?;
        at_most(self.items.len(), only(&[Top], MAX_LIST), "things in this block")?;
        at_most(self.links.len(), only(&[Links], MAX_LIST), "links in this block")?;
        at_most(self.pictures.len(), only(&[Pictures], MAX_PICTURES), "pictures in this block")?;
        at_most(self.achievements.len(), only(&[Badges], MAX_ACHIEVEMENTS), "achievements in this block")?;
        for (at, one) in self.achievements.iter().enumerate() {
            if !one.is_well_formed() || self.achievements[..at].iter().any(|other| (other.app, &other.id) == (one.app, &one.id)) {
                return Err("profile page: an achievement in this block is not one from Steam".into());
            }
        }
        for row in &mut self.rows {
            needed(&mut row.text, "a line", 80)?;
        }
        for item in &mut self.items {
            needed(item, "a thing in a list", 80)?;
        }
        for one in &mut self.links {
            text(&mut one.label, "the name of a link", 40, false)?;
            one.url = link(&one.url)?;
        }
        for one in &mut self.pictures {
            text(&mut one.alt, "the description of a picture", 160, false)?;
            one.url = picture(&one.url)?;
        }
        let words = match self.kind {
            Play => PLAY,
            Hello => HELLO,
            _ => &[],
        };
        for (at, style) in self.styles.iter().enumerate() {
            if !words.contains(&style.as_str()) || self.styles[..at].contains(style) {
                return Err("profile page: a word in this block is not known".into());
            }
        }
        Ok(())
    }
}

impl ProfilePage {
    fn checked(mut self) -> Checked<Self> {
        if self.v != VERSION {
            return Err("profile page: this server does not know this kind of page".into());
        }
        if !is_look(&self.look) {
            return Err("profile page: unknown look".into());
        }
        text(&mut self.headline, "the headline", 80, false)?;
        text(&mut self.pronouns, "the pronouns", 24, false)?;
        at_most(self.stickers.len(), MAX_STICKERS, "stickers")?;
        if !self.stickers.iter().all(|sticker| is_sticker(sticker)) {
            return Err("profile page: a sticker must be one emoji".into());
        }
        at_most(self.blocks.len(), MAX_BLOCKS, "blocks")?;
        for block in &mut self.blocks {
            block.check()?;
        }
        for kind in [BlockKind::Hello, BlockKind::Play, BlockKind::Games, BlockKind::Badges] {
            at_most(self.blocks.iter().filter(|block| block.kind == kind).count(), 1, "block of this kind")?;
        }
        if serde_json::to_vec(&self).map_or(true, |page| page.len() > MAX_BYTES) {
            return Err("profile page: it is too long; take something out".into());
        }
        Ok(self)
    }

    /// The stored page, if it passes today's rules.
    fn stored(media: &Map<String, Value>) -> Option<Self> {
        let page: Self = serde_json::from_value(media.get("page")?.clone()).ok()?;
        page.checked().ok()
    }

    fn achievements(&self) -> impl Iterator<Item = &Achievement> {
        self.blocks.iter().flat_map(|block| &block.achievements)
    }
}

fn stored_rev(media: &Map<String, Value>) -> &str {
    media.get("page").and_then(|page| page["rev"].as_str()).unwrap_or("")
}

/// Put a new page into `media`, or take it out with `null`. The page names the version it was made from,
/// so a second tab cannot silently undo the first. An achievement stays when it was on the page already;
/// a new one needs the proof that Steam said this account has it.
pub(crate) fn replace(media: &mut Map<String, Value>, wanted: &Value, prover: &Prover) -> Checked<()> {
    if wanted.is_null() {
        media.remove("page");
        return Ok(());
    }
    if serde_json::to_vec(wanted).map_or(true, |page| page.len() > 2 * MAX_BYTES) {
        return Err("profile page: it is too long; take something out".into());
    }
    let page: ProfilePage =
        serde_json::from_value(wanted.clone()).map_err(|error| format!("profile page: {error}"))?;
    if page.rev != stored_rev(media) {
        return Err(CHANGED_ELSEWHERE.into());
    }
    let mut page = page.checked()?;
    let before = ProfilePage::stored(media);
    for one in page.blocks.iter_mut().flat_map(|block| &mut block.achievements) {
        let proven = prover.proves(one);
        one.proof.clear();
        if !proven && !before.iter().flat_map(ProfilePage::achievements).any(|kept| kept == one) {
            return Err(format!("profile page: Steam did not confirm the achievement {}; pick it again", one.name));
        }
    }
    page.rev = uuid::Uuid::new_v4().simple().to_string()[..12].to_owned();
    media.insert("page".into(), serde_json::to_value(page).map_err(|error| error.to_string())?);
    Ok(())
}

/// What the member list says about a page: enough to draw the small card, and `rev` to know when the
/// page itself has to be asked for again. Null for somebody without one.
pub(crate) fn hint(media: &Map<String, Value>) -> Value {
    let Some(page) = media.get("page") else { return Value::Null };
    let short = |key: &str, max: usize| {
        page[key].as_str().filter(|text| text.chars().count() <= max && !text.chars().any(char::is_control))
    };
    let look = short("look", 32).filter(|id| is_look(id)).unwrap_or("");
    let frame: Frame = serde_json::from_value(page["frame"].clone()).unwrap_or_default();
    match short("rev", 32) {
        Some(rev) if page["v"] == VERSION && !rev.is_empty() => json!({
            "rev": rev, "look": look, "frame": frame, "pronouns": short("pronouns", 24).unwrap_or(""),
        }),
        _ => Value::Null,
    }
}

async fn media_of(state: &AppState, user_id: u64) -> Result<Option<(Value, Map<String, Value>)>> {
    let Some(record) = state.wdb.get_user_layout(user_id).await? else { return Ok(None) };
    let Ok(root) = serde_json::from_str::<Value>(&record.layout_json) else { return Ok(None) };
    let media = root.get("profile_media").and_then(Value::as_object).cloned().unwrap_or_default();
    Ok(Some((root, media)))
}

/// Whether this account's own page shows this achievement picture.
pub(super) async fn shows_icon(state: &AppState, user_id: u64, app: u32, file: &str) -> Result<bool> {
    let page = media_of(state, user_id).await?.and_then(|(_, media)| ProfilePage::stored(&media));
    Ok(page.is_some_and(|page| page.achievements().any(|one| one.app == app && one.icon == file)))
}

/// `GET /api/user/profile/{id}/page`: `{"page": {...}}`, or null for somebody without one. Of the account's
/// layout record it returns this one slot and nothing else.
pub(super) async fn read_page(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> Result<Json<Value>> {
    let hidden = crate::guest_visibility::is_guest_viewer(&state, auth.user_id, auth.is_guest).await
        && !crate::guest_visibility::guest_sees(&state, auth.user_id, id).await?;
    if hidden || id <= 0 || state.wdb.get_user(id as u64).await?.is_none() {
        return Err(AppError::NotFound(format!("User {id} not found")));
    }
    let page = media_of(&state, id as u64).await?.and_then(|(_, media)| ProfilePage::stored(&media));
    Ok(Json(json!({ "page": page })))
}

/// `DELETE /api/user/profile/{id}/page`: your own, or that of somebody you outrank. Staff can take a page
/// down; they cannot write on it.
pub(super) async fn remove_page(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> Result<Json<Value>> {
    if id <= 0 || (auth.user_id != id && !state.outranks(auth.user_id, id).await) {
        return Err(AppError::Forbidden("You cannot remove this profile page".into()));
    }
    if let Some((root, mut media)) = media_of(&state, id as u64).await? {
        if media.remove("page").is_some() {
            let root = super::user::merge_user_container(root, "profile_media", Value::Object(media));
            state.wdb.upsert_user_layout(id as u64, &root.to_string()).await?;
            if auth.user_id != id {
                tracing::info!(actor = auth.user_id, target = id, "staff removed a profile page");
            }
            crate::socketio::republish_profile(&state, id).await;
        }
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::super::achievements::proven;
    use super::*;

    fn page(blocks: Value) -> Value {
        json!({ "v": 1, "look": "krathong", "headline": " Hello ", "blocks": blocks })
    }

    fn save(wanted: Value) -> Checked<Map<String, Value>> {
        let mut media = Map::new();
        put(&mut media, &wanted).map(|()| media)
    }

    fn put(media: &mut Map<String, Value>, wanted: &Value) -> Checked<()> {
        replace(media, wanted, &Prover { secret: "secret", user_id: 7 })
    }

    #[test]
    fn an_achievement_needs_its_proof_once() {
        let badges = |one: &Achievement| json!([{ "type": "badges", "achievements": [one] }]);
        let one = proven("secret", 7, "Ante Up!");
        let mut media = save(page(badges(&one))).unwrap();
        assert!(!media["page"].to_string().contains("proof"));
        let mut kept = one.clone();
        kept.proof.clear();
        let mut again = page(badges(&kept));
        again["rev"] = json!(stored_rev(&media));
        put(&mut media, &again).expect("it was on the page already");

        let mut better = kept.clone();
        better.rare = Some(1);
        for refused in [better, kept, proven("secret", 8, "Ante Up!"), proven("other", 7, "Ante Up!")] {
            assert!(save(page(badges(&refused))).is_err(), "{refused:?}");
        }
        assert!(save(page(json!([{ "type": "badges", "achievements": [one, one] }]))).is_err(), "twice");
        assert!(save(page(json!([{ "type": "about", "text": "a", "achievements": [one] }]))).is_err());
        assert!(save(page(json!([{ "type": "badges" }, { "type": "badges" }]))).is_err());
        save(page(json!([{ "type": "badges" }]))).expect("only the badges of the server");
    }

    #[test]
    fn a_page_is_tidied_stored_and_read_back() {
        let media = save(page(json!([
            { "type": "about", "text": "  Two\nlines  " },
            { "type": "now", "side": true, "rows": [{ "doing": "reading", "text": "A map" }] },
            { "type": "links", "links": [{ "label": "Shop", "url": "https://EXAMPLE.org" }] },
            { "type": "pictures", "pictures": [{ "url": "/uploads/a.png?lk=0", "alt": "A boat" }] },
            { "type": "play", "styles": ["relaxed", "voice"], "text": "Evenings" },
            { "type": "games" }
        ])))
        .unwrap();
        let stored = serde_json::to_value(ProfilePage::stored(&media).unwrap()).unwrap();
        assert_eq!(stored, media["page"], "reading changes nothing");
        assert_eq!(stored["headline"], "Hello");
        assert_eq!(stored["blocks"][0]["text"], "Two\nlines");
        assert_eq!(stored["blocks"][2]["links"][0]["url"], "https://example.org/");
        assert_eq!(stored["blocks"][3]["pictures"][0]["url"], "/uploads/a.png", "a key is never stored");
        assert_eq!(hint(&media)["look"], "krathong");
        assert_eq!(hint(&media)["rev"], stored["rev"]);
        assert!(hint(&media).get("blocks").is_none());
    }

    #[test]
    fn a_picture_from_another_host_is_refused() {
        for url in [
            "https://tracker.example/a.png", "//tracker.example/a.png", "/api/user/me", "/uploads/", "/uploads/../secret",
            "/uploads/a/b.png", "/uploads/a.png?x=1", "https://tracker.example/uploads/a.png", "data:image/png;base64,AA", "",
        ] {
            let wanted = page(json!([{ "type": "pictures", "pictures": [{ "url": url }] }]));
            assert!(save(wanted).is_err(), "{url}");
        }
    }

    #[test]
    fn what_is_not_on_the_list_is_refused() {
        for wanted in [
            json!({ "v": 2 }),
            json!({ "blocks": [] }),
            json!({ "v": 1, "css": "body{}" }),
            json!({ "v": 1, "look": "a;b" }),
            json!({ "v": 1, "look": "Dark" }),
            json!({ "v": 1, "frame": "url(x)" }),
            json!({ "v": 1, "headline": "a\nb" }),
            json!({ "v": 1, "stickers": ["hello"] }),
            json!({ "v": 1, "stickers": ["🌿🌿"] }),
            page(json!([{ "type": "html", "text": "<b>" }])),
            page(json!([{ "type": "about", "text": "a".repeat(1501) }])),
            page(json!([{ "type": "about", "text": "a", "onclick": "x" }])),
            page(json!([{ "type": "games", "text": "a" }])),
            page(json!([{ "type": "top", "items": [""] }])),
            page(json!([{ "type": "top", "items": vec!["a"; 9] }])),
            page(json!([{ "type": "play", "styles": ["anytime"] }])),
            page(json!([{ "type": "hello", "styles": ["slow", "slow"] }])),
            page(json!([{ "type": "games" }, { "type": "games" }])),
            page(json!([{ "type": "links", "links": [{ "url": "javascript:alert(1)" }] }])),
            page(json!([{ "type": "links", "links": [{ "url": "https://bank.example@evil.example/" }] }])),
            page(Value::Array(vec![json!({ "type": "about", "text": "a" }); 13])),
            page(Value::Array(vec![json!({ "type": "about", "text": "字".repeat(1500) }); 12])),
        ] {
            assert!(save(wanted.clone()).is_err(), "{wanted}");
        }
    }

    #[test]
    fn stickers_are_whole_emoji() {
        for sticker in ["🌿", "❤️", "👩‍🎨", "🇹🇭", "👍🏽", "1️⃣"] {
            assert!(is_sticker(sticker), "{sticker}");
        }
        for text in ["", "a", "🌿 ", "🇹", "\u{200d}"] {
            assert!(!is_sticker(text), "{text:?}");
        }
    }

    #[test]
    fn a_second_tab_cannot_undo_the_first() {
        let mut media = save(page(json!([]))).unwrap();
        let rev = stored_rev(&media).to_owned();
        assert!(put(&mut media, &page(json!([]))).is_err(), "made from nothing");
        let mut next = page(json!([]));
        next["rev"] = json!(rev);
        put(&mut media, &next).unwrap();
        assert_ne!(stored_rev(&media), rev);
        assert!(put(&mut media, &next).is_err(), "made from the first one");
        put(&mut media, &Value::Null).unwrap();
        assert_eq!(hint(&media), Value::Null);
    }

    #[test]
    fn a_stored_page_that_does_not_pass_is_not_shown_and_not_lost() {
        for stored in [json!({ "v": 9, "rev": "a", "look": "x" }), json!("text"), json!({ "v": 1, "css": "x" })] {
            let media: Map<String, Value> = [("page".to_owned(), stored.clone())].into_iter().collect();
            assert!(ProfilePage::stored(&media).is_none());
            assert_eq!(hint(&media), Value::Null, "{stored}");
            assert_eq!(super::super::user::sanitize_stored_profile_media(media)["page"], stored);
        }
        let odd = json!({ "v": 1, "rev": "a", "look": "a;b", "frame": "evil", "pronouns": "x".repeat(99) });
        let media: Map<String, Value> = [("page".to_owned(), odd)].into_iter().collect();
        assert_eq!(hint(&media), json!({ "rev": "a", "look": "", "frame": "none", "pronouns": "" }));
    }
}
