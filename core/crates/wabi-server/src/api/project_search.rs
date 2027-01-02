//! Finds what was written in a Project, or in every room somebody is in: cards,
//! decisions, reviews, wiki pages, forum posts, chat messages and file names.
//!
//! Nothing is indexed or kept. Each search reads the rooms that this account can
//! open at that moment, and asks for each again before it answers. Private chats are
//! never read, encrypted text is never matched, and an answer says when it stopped
//! before the oldest messages.
use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use wabidb::{
    domain::{Channel, ChannelKind},
    engine::wabi_store::WabiStore,
    projections::messages::MessagePageCursor,
};

use super::{project_news::hide_spoilers, project_tasks::require_project};
use crate::{
    ai_spaces::is_hidden,
    api::e2ee::{is_ciphertext, room_blocks_server_content},
    auth_extractor::AuthUser,
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

/// How many messages one search reads, the newest first.
const MOST_MESSAGES: usize = 40_000;
const PAGE: usize = 500;
const MOST_ROWS: usize = 100;
/// How many rows a search holds while it reads on. Then only the best `MOST_ROWS` stay.
const HELD_ROWS: usize = 1_000;
const MOST_ROOMS: usize = 500;
const SNIPPET: usize = 180;
/// A search reads a lot at once; the rest of the server goes first.
static AT_ONCE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/{channel_id}/search", get(search))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Card,
    Decision,
    Review,
    Page,
    Post,
    Message,
    /// A picture or other file, by its name or caption.
    File,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Asked {
    q: String,
    #[serde(default)]
    kind: Option<Kind>,
    #[serde(default)]
    since_micros: Option<i64>,
    #[serde(default)]
    until_micros: Option<i64>,
    /// Every room the person is in, not only this Project.
    #[serde(default)]
    everywhere: bool,
    /// For a connection that was given a Project's cards and wiki only.
    #[serde(skip)]
    pub(super) without_talk: bool,
    /// One of the words is enough; the rows then say how many they have. For a small model,
    /// which asks with words of its own.
    #[serde(skip)]
    any_word: bool,
}

impl Asked {
    pub(super) fn of_tool(args: &Value, without_talk: bool) -> Result<Self> {
        let kind = args.get("kind").map(|kind| serde_json::from_value(kind.clone())).transpose().map_err(|_| AppError::BadRequest("Invalid tool arguments".into()))?;
        Ok(Self {
            q: args["query"].as_str().unwrap_or_default().to_owned(),
            kind,
            since_micros: args["sinceMicros"].as_i64(),
            until_micros: args["untilMicros"].as_i64(),
            everywhere: false,
            without_talk,
            any_word: args[super::ai_workflow::ANY_WORD] == true,
        })
    }

    fn words(&self) -> Result<Vec<String>> {
        let words: Vec<String> = self.q.split_whitespace().map(str::to_lowercase).collect();
        if words.iter().map(|word| word.chars().count()).sum::<usize>() < 2 || self.q.chars().count() > 200 || words.len() > 12 {
            return Err(AppError::BadRequest("Search for 2 to 200 characters, at most 12 words".into()));
        }
        Ok(words)
    }

    fn wants(&self, kind: Kind) -> bool {
        self.kind.is_none_or(|wanted| wanted == kind) && !(self.without_talk && matches!(kind, Kind::Post | Kind::Message | Kind::File))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    kind: Kind,
    room_id: String,
    room_name: String,
    /// Of the card, decision, review, page, post or message.
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    title: String,
    snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    link: Option<String>,
    /// It says neither what it is nor its name. A file of an album has no message that a page from before this could open, so this is not its state.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    covered: bool,
    /// The number of a picture in the gallery of that room.
    #[serde(skip_serializing_if = "Option::is_none")]
    work_id: Option<String>,
    author_user_id: Option<u64>,
    at_micros: i64,
    #[serde(skip)]
    in_title: bool,
    /// Where one word is enough: how many were found here.
    #[serde(skip_serializing_if = "Option::is_none")]
    words_found: Option<u32>,
}

struct Hunt<'a> {
    words: Vec<String>,
    asked: &'a Asked,
    /// The best so far, not in order.
    hits: Vec<Hit>,
    /// For each room how many rows were found there in all, and one bit for each word that was in one.
    found: HashMap<String, (usize, u16)>,
    messages_left: usize,
    /// Some messages were too old to be reached.
    stopped_early: bool,
}

/// How far a search has come in the messages of one room.
struct Talk<'a> {
    room: &'a Channel,
    cutoff: Option<i64>,
    /// The oldest message that was read.
    before: Option<String>,
    read: bool,
}

/// What a row is, besides the text that is searched.
struct Row<'a> {
    kind: Kind,
    id: &'a str,
    title: &'a str,
    author: Option<u64>,
    at: i64,
}

impl<'a> Hunt<'a> {
    fn new(words: Vec<String>, asked: &'a Asked, messages_left: usize) -> Self {
        Self { words, asked, hits: vec![], found: HashMap::new(), messages_left, stopped_early: false }
    }

    /// The best rows in order, as many as an answer has.
    fn keep_the_best(&mut self) {
        self.hits.sort_by(|a, b| b.words_found.cmp(&a.words_found).then(b.in_title.cmp(&a.in_title)).then(b.at_micros.cmp(&a.at_micros)).then_with(|| a.id.cmp(&b.id)));
        self.hits.truncate(MOST_ROWS);
    }

    fn in_time(&self, at: i64) -> bool {
        self.asked.since_micros.is_none_or(|since| at >= since) && self.asked.until_micros.is_none_or(|until| at <= until)
    }

    /// Every word has to be somewhere in the title or the texts, unless one of them will do.
    fn look(&mut self, room: &Channel, row: Row, texts: &[&str]) -> Option<&mut Hit> {
        if !self.asked.wants(row.kind) || !self.in_time(row.at) {
            return None;
        }
        let title = row.title.to_lowercase();
        let lower: Vec<String> = texts.iter().map(|text| text.to_lowercase()).collect();
        let here = self.words.iter().enumerate().filter(|(_, word)| title.contains(*word) || lower.iter().any(|text| text.contains(*word))).fold(0u16, |here, (at, _)| here | 1 << at);
        let found = here.count_ones();
        if found == 0 || (!self.asked.any_word && found < self.words.len() as u32) {
            return None;
        }
        let (rows, words) = self.found.entry(room.channel_id.clone()).or_default();
        *rows += 1;
        *words |= here;
        if self.hits.len() >= HELD_ROWS {
            self.keep_the_best();
        }
        let shown = lower.iter().position(|text| self.words.iter().any(|word| text.contains(word))).or_else(|| texts.iter().position(|text| !text.trim().is_empty()));
        self.hits.push(Hit {
            kind: row.kind,
            room_id: room.channel_id.clone(),
            room_name: room.name.clone(),
            id: row.id.to_owned(),
            thread_id: None,
            title: if matches!(row.kind, Kind::File) { row.title.chars().take(200).collect() } else { short_title(row.title) },
            snippet: shown.map(|at| snippet(&hide_spoilers(texts[at]), &self.words)).unwrap_or_default(),
            state: None,
            link: None,
            covered: false,
            work_id: None,
            author_user_id: row.author,
            at_micros: row.at,
            in_title: self.words.iter().all(|word| title.contains(word)),
            words_found: self.asked.any_word.then_some(found),
        });
        self.hits.last_mut()
    }
}

impl Hit {
    /// Found, and still behind its veil until somebody opens it there: neither what it says nor its name.
    fn veil(&mut self) {
        self.title.clear();
        self.snippet.clear();
        self.link = None;
        self.covered = true;
    }
}

/// A title without what it hides between `||`.
fn short_title(title: &str) -> String {
    hide_spoilers(title).chars().take(200).collect()
}

/// The piece of a text around the first word that was found. What the text hides is taken out before this:
/// a word in there is found, and the piece does not say so.
fn snippet(text: &str, words: &[String]) -> String {
    let chars: Vec<char> = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().collect();
    let small: Vec<char> = chars.iter().map(|c| c.to_lowercase().next().unwrap_or(*c)).collect();
    let found = words.iter().filter_map(|word| {
        let word: Vec<char> = word.chars().collect();
        small.windows(word.len().max(1)).position(|part| part == word)
    }).min().unwrap_or(0);
    let start = if chars.len() <= SNIPPET { 0 } else { found.saturating_sub(SNIPPET / 3).min(chars.len() - SNIPPET) };
    let end = (start + SNIPPET).min(chars.len());
    let cut = |yes: bool| if yes { "…" } else { "" };
    format!("{}{}{}", cut(start > 0), chars[start..end].iter().collect::<String>(), cut(end < chars.len()))
}

pub(super) async fn search(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Query(asked): Query<Asked>) -> Result<Json<Value>> {
    let words = asked.words()?;
    if asked.everywhere && auth.is_bot {
        return Err(AppError::Forbidden("An AI account searches one room at a time".into()));
    }
    let _turn = AT_ONCE.acquire().await.map_err(|error| AppError::Internal(error.to_string()))?;
    let mut too_many = 0;
    let rooms = {
        let _membership = state.membership_gate.read().await;
        let _authorization = auth.admit_current(&state).await?;
        let here = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        let mut rooms = vec![here];
        if asked.everywhere {
            for room in channel_access::discoverable_channels(&state, auth.user_id).await? {
                let skip = room.channel_id == channel_id || channel_access::is_conversation(room.channel_kind) || matches!(room.channel_kind, ChannelKind::Category);
                // Only rooms they joined: staff do not search rooms they merely could open.
                if !skip && channel_access::is_member(&state, auth.user_id, &room.channel_id).await? {
                    if rooms.len() < MOST_ROOMS { rooms.push(room) } else { too_many += 1 }
                }
            }
        }
        rooms
    };
    find(&state, &auth, None, Some(&channel_id), (&rooms, too_many), &asked, words).await.map(Json)
}

/// For an AI that is connected to the whole server: in these rooms, whatever their kind. `member`
/// is the person it works for, who has to be able to open each of them too.
pub(super) async fn in_rooms(state: &Arc<AppState>, bot: &AuthUser, member: i64, ids: &[&str], asked: &Asked) -> Result<Value> {
    let words = asked.words()?;
    let _turn = AT_ONCE.acquire().await.map_err(|error| AppError::Internal(error.to_string()))?;
    let rooms = {
        let _membership = state.membership_gate.read().await;
        let _authorization = bot.admit_current(state).await?;
        let mut rooms = vec![];
        for id in ids.iter().take(MOST_ROOMS) {
            if let Ok(room) = opens(state, bot, Some(member), id).await {
                rooms.push(room);
            }
        }
        rooms
    };
    let here = if let [one] = ids { Some(*one) } else { None };
    find(state, bot, Some(member), here, (&rooms, ids.len().saturating_sub(MOST_ROOMS)), asked, words).await
}

async fn opens(state: &AppState, auth: &AuthUser, member: Option<i64>, id: &str) -> Result<Channel> {
    let room = channel_access::require_access(state, auth.user_id, id).await?;
    if let Some(member) = member {
        channel_access::require_access(state, member, id).await?;
    }
    Ok(room)
}

/// `here` is the room that was asked about: if it closes meanwhile, that is the answer. Beside the
/// rooms stands how many more there would have been.
async fn find(state: &Arc<AppState>, auth: &AuthUser, member: Option<i64>, here: Option<&str>, rooms: (&[Channel], usize), asked: &Asked, words: Vec<String>) -> Result<Value> {
    for _ in 0..3 {
        if let Some(found) = find_once(state, auth, member, here, rooms, asked, words.clone()).await? {
            return Ok(found);
        }
    }
    Err(AppError::BadRequest("Rooms were closing while this was searched. Please search again".into()))
}

/// `None` when a room closed meanwhile whose rows had taken the place of others.
async fn find_once(state: &Arc<AppState>, auth: &AuthUser, member: Option<i64>, here: Option<&str>, (rooms, too_many): (&[Channel], usize), asked: &Asked, words: Vec<String>) -> Result<Option<Value>> {
    let mut hunt = Hunt::new(words, asked, MOST_MESSAGES);
    let mut open = vec![];
    let mut talks = vec![];
    for room in rooms {
        if opens(state, auth, member, &room.channel_id).await.is_err() || room_blocks_server_content(&state.config.data_dir, &room.channel_id)? {
            continue;
        }
        open.push(room);
        let cutoff = look_in(state, auth, room, &mut hunt).await?;
        if asked.wants(Kind::Message) || asked.wants(Kind::File) {
            talks.push(Talk { room, cutoff, before: None, read: false });
        }
        tokio::task::yield_now().await;
    }
    look_in_talk(state, &mut talks, &mut hunt).await?;
    // Before the gate: whoever changes the members of a room waits for it.
    hunt.keep_the_best();
    // Reading took a while. A room that closed meanwhile gives nothing.
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(state).await?;
    let mut still = std::collections::HashSet::new();
    for room in &open {
        if opens(state, auth, member, &room.channel_id).await.is_ok() {
            still.insert(room.channel_id.as_str());
        }
    }
    if let Some(here) = here.filter(|here| !still.contains(here)) {
        opens(state, auth, member, here).await?;
    }
    let Hunt { words, mut hits, found, messages_left, stopped_early, .. } = hunt;
    hits.retain(|hit| still.contains(hit.room_id.as_str()));
    let (total, anywhere) = found.iter().filter(|(room, _)| still.contains(room.as_str())).fold((0, 0), |(all, any), (_, (rows, words))| (all + rows, any | words));
    if hits.len() < total.min(MOST_ROWS) {
        return Ok(None);
    }
    let nowhere: Vec<_> = words.iter().enumerate().filter(|(at, _)| anywhere & (1 << at) == 0).map(|(_, word)| word).collect();
    // An AI hears the name of a file. It opens none that somebody posted, so it gets no address either.
    // (One that stands in a text it can read there whole.)
    if auth.is_bot {
        hits.iter_mut().for_each(|hit| hit.link = None);
    }
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(state, auth.user_id, hits.iter().filter_map(|hit| hit.author_user_id.map(|id| id as i64))).await;
    }
    let mut out = json!({
        "items": hits, "total": total, "roomsSearched": still.len(), "messagesRead": MOST_MESSAGES - messages_left, "olderMessagesNotRead": stopped_early,
    });
    if too_many > 0 {
        out["roomsNotSearched"] = json!(too_many);
    }
    if asked.any_word {
        out["foundNowhere"] = json!(nowhere);
    }
    Ok(Some(out))
}

/// Everything in a room but its messages. Gives the time before which this account sees nothing there.
async fn look_in(state: &AppState, auth: &AuthUser, room: &Channel, hunt: &mut Hunt<'_>) -> Result<Option<i64>> {
    let id = room.channel_id.as_str();
    let cutoff = channel_access::history_cutoff(state, auth, room).await?;
    let hidden = |at: i64| is_hidden(cutoff, at);
    if matches!(room.channel_kind, ChannelKind::Planning | ChannelKind::Lore) {
        if hunt.asked.wants(Kind::Card) {
            for card in state.wdb.list_project_tasks(id)? {
                let steps = card.checklist.iter().map(|step| step.title.as_str()).collect::<Vec<_>>().join(", ");
                let question = card.decision.as_ref().map(|open| open.question.as_str()).unwrap_or_default();
                let row = Row { kind: Kind::Card, id: &card.task_id, title: &card.title, author: card.assignee_user_id, at: card.updated_at_micros };
                if let Some(hit) = hunt.look(room, row, &[&card.description, &card.notes, question, card.blocked_reason.as_deref().unwrap_or_default(), &steps]) {
                    hit.state = Some(json!(card.status));
                }
            }
        }
        if hunt.asked.wants(Kind::Decision) {
            for made in state.wdb.list_project_decisions(id)?.into_iter().filter(|made| !hidden(made.created_at_micros)) {
                let row = Row { kind: Kind::Decision, id: &made.decision_id, title: &made.question, author: Some(made.decided_by_user_id.unwrap_or(made.suggested_by_user_id)), at: made.decided_at_micros.unwrap_or(made.created_at_micros) };
                if let Some(hit) = hunt.look(room, row, &[&made.answer, &made.reason, &made.decided_note, &made.source]) {
                    // Without it an idea could be taken for something agreed.
                    hit.state = Some(json!(made.state));
                }
            }
        }
        if hunt.asked.wants(Kind::Review) {
            for review in state.wdb.list_project_reviews(id)?.into_iter().filter(|review| !hidden(review.created_at_micros)) {
                let said = review.verdicts.iter().map(|said| said.note.as_str()).collect::<Vec<_>>().join(" ");
                let shown = review.items.iter().map(|item| item.label.as_str()).chain(review.checks.iter().map(|check| check.name.as_str())).collect::<Vec<_>>().join(", ");
                let row = Row { kind: Kind::Review, id: &review.review_id, title: &review.title, author: Some(review.asked_by_user_id), at: review.updated_at_micros };
                if let Some(hit) = hunt.look(room, row, &[&review.summary, &said, &shown]) {
                    hit.state = Some(json!(review.state));
                }
            }
        }
    }
    if hunt.asked.wants(Kind::Page) {
        for page in state.wdb.list_wiki_pages(id).await?.into_iter().filter(|page| !page.is_deleted && !hidden(page.created_at_micros)) {
            hunt.look(room, Row { kind: Kind::Page, id: &page.page_id, title: &page.title, author: Some(page.author_user_id), at: page.updated_at_micros }, &[&page.body]);
        }
    }
    if hunt.asked.wants(Kind::Post) {
        for thread in state.wdb.list_forum_threads(id).await?.into_iter().filter(|thread| !thread.is_deleted && !hidden(thread.created_at_micros)) {
            for post in state.wdb.list_forum_posts(id, &thread.thread_id).await?.into_iter().filter(|post| !post.is_deleted && !hidden(post.created_at_micros)) {
                // Answers are found by their own words, or the title would bring them all.
                let title = if post.is_thread_starter { thread.title.as_str() } else { "" };
                let row = Row { kind: Kind::Post, id: &post.post_id, title, author: Some(post.author_user_id), at: post.created_at_micros };
                if let Some(hit) = hunt.look(room, row, &[&post.body]) {
                    hit.thread_id = Some(thread.thread_id.clone());
                    hit.title = short_title(&thread.title);
                }
            }
        }
    }
    if hunt.asked.wants(Kind::File) {
        for album in state.wdb.list_albums("channel", id).await?.into_iter().filter(|album| !album.is_deleted && !hidden(album.created_at_micros)) {
            for item in state.wdb.list_items(&album.album_id).await?.into_iter().filter(|item| !item.is_deleted && !hidden(item.created_at_micros)) {
                let row = Row { kind: Kind::File, id: &item.item_id, title: &item.name, author: item.added_by_user_id, at: item.created_at_micros };
                if let Some(hit) = hunt.look(room, row, &[item.caption.as_deref().unwrap_or_default(), &album.name]) {
                    hit.link = Some(item.url.clone());
                    hit.work_id = Some(format!("album-{}-item-{}", album.album_id, item.item_id));
                    if item.is_spoiler || room.force_spoiler {
                        hit.veil();
                    }
                }
            }
        }
    }
    Ok(cutoff)
}

/// Each room gets as much as the others, or a busy one would leave nothing of today's talk in the rest.
/// What the quiet ones did not need is shared out again.
async fn look_in_talk(state: &AppState, talks: &mut [Talk<'_>], hunt: &mut Hunt<'_>) -> Result<()> {
    loop {
        let unread = talks.iter().filter(|talk| !talk.read).count();
        let share = hunt.messages_left.checked_div(unread).unwrap_or(0);
        if share == 0 {
            hunt.stopped_early |= unread > 0;
            return Ok(());
        }
        for talk in talks.iter_mut().filter(|talk| !talk.read) {
            messages_in(state, talk, share, hunt).await?;
        }
    }
}

/// At most so many more, from the newest back, until the time asked for or the start of the room.
async fn messages_in(state: &AppState, talk: &mut Talk<'_>, most: usize, hunt: &mut Hunt<'_>) -> Result<()> {
    let room = talk.room;
    let oldest = hunt.asked.since_micros.unwrap_or(0).max(talk.cutoff.unwrap_or(0));
    let mut left = most.min(hunt.messages_left);
    while left > 0 {
        let cursor = talk.before.as_deref().map_or(MessagePageCursor::Latest, MessagePageCursor::Before);
        let (page, more) = match state.wdb.list_messages_within(&room.channel_id, cursor, PAGE.min(left), crate::adapter::PAGE_BYTES).await {
            // The message to read on from was removed for good meanwhile.
            Err(wabidb::error::WabiError::Validation { .. }) => {
                hunt.stopped_early = true;
                talk.read = true;
                return Ok(());
            }
            page => page?,
        };
        let Some(first) = page.first() else {
            talk.read = true;
            return Ok(());
        };
        left -= page.len();
        hunt.messages_left -= page.len();
        let (next, reached) = (first.message_id.clone(), first.created_at_micros < oldest);
        for message in page.iter().filter(|message| !message.is_deleted && message.created_at_micros >= oldest && !is_ciphertext(&message.content)) {
            let row = |kind, title| Row { kind, id: message.message_id.as_str(), title, author: Some(message.author_user_id), at: message.created_at_micros };
            let veiled = message.is_spoiler || room.force_spoiler;
            if let Some(hit) = hunt.look(room, row(Kind::Message, ""), &[&message.content]) {
                if veiled {
                    hit.veil();
                    hit.state = Some(json!("spoiler"));
                    // One line for a covered message: a second one would only say that it has a file.
                    continue;
                }
            }
            for file in &message.files {
                if let Some(hit) = hunt.look(room, row(Kind::File, &file.file_name), &[]) {
                    if veiled {
                        // Without their names several would be the same line.
                        hit.veil();
                        hit.state = Some(json!("spoiler"));
                        break;
                    }
                    hit.state = Some(json!("message"));
                    hit.link = Some(file.file_url.clone());
                }
            }
        }
        talk.before = Some(next);
        if !more || reached {
            talk.read = true;
            return Ok(());
        }
        tokio::task::yield_now().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connection_for_one_project_gets_no_talk() {
        let asked = Asked::of_tool(&json!({"query": "beans"}), true).unwrap();
        assert!([Kind::Card, Kind::Decision, Kind::Review, Kind::Page].into_iter().all(|kind| asked.wants(kind)));
        assert!(![Kind::Post, Kind::Message, Kind::File].into_iter().any(|kind| asked.wants(kind)));
        assert!(Asked::of_tool(&json!({"query": "beans"}), false).unwrap().wants(Kind::Message));
    }

    #[tokio::test]
    async fn a_busy_room_leaves_the_others_their_share() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::api::blobs::tests::blob_test_state(&dir).await;
        let mia = state.wdb.create_user("mia", None, "x").await.unwrap();
        let mut rooms = vec![];
        for (name, many) in [("busy", 30), ("quiet", 3), ("loud", 30)] {
            let room = state.wdb.create_channel(name, ChannelKind::Text, mia, false).await.unwrap();
            for at in 0..many {
                state.wdb.send_message(&room, mia, &format!("beans {at}"), false, &[]).await.unwrap();
            }
            rooms.push(state.wdb.get_channel(&room).await.unwrap().unwrap());
        }
        let asked = Asked::of_tool(&json!({"query": "beans"}), false).unwrap();
        // 13 for each at first. Of the ten that the quiet one did not need, five go to each of the others.
        for (messages_left, read, stopped_early) in [(40, [18, 3, 18], true), (63, [30, 3, 30], false), (2, [0, 0, 0], true)] {
            let mut hunt = Hunt::new(asked.words().unwrap(), &asked, messages_left);
            let mut talks: Vec<_> = rooms.iter().map(|room| Talk { room, cutoff: None, before: None, read: false }).collect();
            look_in_talk(&state, &mut talks, &mut hunt).await.unwrap();
            let of = |room: &Channel| hunt.hits.iter().filter(|hit| hit.room_id == room.channel_id).count();
            assert_eq!(([of(&rooms[0]), of(&rooms[1]), of(&rooms[2])], hunt.stopped_early), (read, stopped_early), "{messages_left}");
            assert!(read[0] == 0 || hunt.hits.iter().any(|hit| hit.snippet == "beans 29"), "the newest come first");
        }
    }

    #[tokio::test]
    async fn a_word_that_is_everywhere_does_not_fill_the_memory() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::api::blobs::tests::blob_test_state(&dir).await;
        let mut rooms = vec![];
        for name in ["first", "second"] {
            let room = state.wdb.create_channel(name, ChannelKind::Text, 1, false).await.unwrap();
            rooms.push(state.wdb.get_channel(&room).await.unwrap().unwrap());
        }
        let asked = Asked { any_word: true, ..Asked::of_tool(&json!({"query": "beans soup oats"}), false).unwrap() };
        let mut hunt = Hunt::new(asked.words().unwrap(), &asked, 0);
        for at in 0..5_000 {
            // The best two are among the first, which are the oldest.
            let text = match at { 7 | 8 => "beans and soup", _ if at % 2 == 0 => "beans", _ => "soup" };
            let id = at.to_string();
            let hit = hunt.look(&rooms[usize::from(at >= 4_000)], Row { kind: Kind::Message, id: &id, title: "", author: None, at }, &[text]).unwrap();
            assert_eq!(hit.id, id, "what comes back is this row");
            assert!(hunt.hits.len() <= HELD_ROWS);
        }
        hunt.keep_the_best();
        let ids: Vec<_> = hunt.hits.iter().map(|hit| hit.id.as_str()).collect();
        assert_eq!((ids.len(), &ids[..4]), (MOST_ROWS, &["8", "7", "4999", "4998"][..]));
        assert_eq!([&rooms[0], &rooms[1]].map(|room| hunt.found[&room.channel_id]), [(4_000, 0b011), (1_000, 0b011)]);
    }

    /// The rows of a busy room push out those of the others. If it closes before the answer, those are
    /// looked for once more.
    #[tokio::test]
    async fn a_room_that_closes_meanwhile_takes_nothing_of_the_others_along() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::api::blobs::tests::blob_test_state(&dir).await;
        let id = state.wdb.create_user("mia", None, "x").await.unwrap();
        let now = chrono::Utc::now().timestamp();
        let mia = AuthUser { user_id: id as i64, username: "mia".into(), is_guest: false, jti: "test".into(), exp: now + 3600, iat: now, is_bot: false };
        let mut rooms = vec![];
        for (name, many) in [("quiet", 3), ("busy", 2 * MOST_ROWS)] {
            let room = state.wdb.create_channel(name, ChannelKind::Text, id, false).await.unwrap();
            state.wdb.add_channel_member(&room, id, wabidb::domain::MemberRole::Member).await.unwrap();
            for at in 0..many {
                state.wdb.send_message(&room, id, &format!("beans {at}"), false, &[]).await.unwrap();
            }
            rooms.push(state.wdb.get_channel(&room).await.unwrap().unwrap());
        }
        let asked = Asked::of_tool(&json!({"query": "beans"}), false).unwrap();
        let find = || find(&state, &mia, None, None, (&rooms, 0), &asked, asked.words().unwrap());
        let names = |found: &Value| found["items"].as_array().unwrap().iter().map(|hit| hit["roomName"].as_str().unwrap().to_owned()).collect::<std::collections::BTreeSet<_>>();
        let found = find().await.unwrap();
        assert_eq!((found["total"].as_u64(), names(&found)), (Some(203), ["busy".to_owned()].into()));

        // It has read everything by then, and waits to ask who may still open what.
        let members = state.membership_gate.write().await;
        let search = find();
        tokio::pin!(search);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(500), search.as_mut()).await.is_err());
        state.wdb.delete_channel(&rooms[1].channel_id, id).await.unwrap();
        drop(members);
        let found = search.await.unwrap();
        assert_eq!((found["total"].as_u64(), names(&found)), (Some(3), ["quiet".to_owned()].into()));
    }

    #[test]
    fn a_snippet_shows_the_place_that_was_found() {
        let words = |text: &str| text.split_whitespace().map(str::to_lowercase).collect::<Vec<_>>();
        assert_eq!(snippet("Sage  green\nwalls", &words("GREEN")), "Sage green walls");
        let long = format!("{} Fliesen für die Küche {}", "vorher ".repeat(60), "nachher ".repeat(60));
        let found = snippet(&long, &words("küche"));
        assert!(found.contains("Küche") && found.starts_with('…') && found.ends_with('…'), "{found}");
        assert_eq!(found.chars().count(), SNIPPET + 2);
        assert_eq!(snippet("กระเบื้องห้องครัว", &words("ห้องครัว")), "กระเบื้องห้องครัว");
        assert_eq!(snippet("", &words("x")), "");
    }
}
