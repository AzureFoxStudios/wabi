//! What is new in a project, for its Discussion: the forum posts, wiki pages and
//! gallery pictures something happened to last, each as short as one entry of a
//! conversation needs it. It is read from what those three pages keep, for the
//! same people and under the same rules; nothing is stored for it.
use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, LazyLock, Mutex, OnceLock, PoisonError},
};

use axum::{
    extract::{Path, Query, State},
    Json, Router,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::{
    domain::{ForumPost, WikiPage, WikiRevision},
    engine::wabi_store::WabiStore,
    projections::{
        forum::ForumProjection,
        gallery::GalleryFeedbackProjection,
    },
};

use super::{albums, project_tasks::require_project};
use crate::{ai_spaces, auth_extractor::AuthUser, channel_access, error::Result, forum_votes, state::AppState};

/// Whoever reads further back finds the rest on the page itself.
const POSTS: usize = 60;
const PAGES: usize = 40;
const PICTURES: usize = 240;
/// Saves of one page this close together are one piece of work.
const BURST_MICROS: i64 = 15 * 60 * 1_000_000;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/{channel_id}/news", axum::routing::get(news))
}

#[derive(Deserialize)]
struct Wanted {
    /// `forum`, `wiki` and `gallery`, with commas; all three when left out.
    kinds: Option<String>,
}

async fn news(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Query(wanted): Query<Wanted>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    let cutoff = channel_access::history_cutoff_of(&state, &auth, &channel_id).await?;
    let wants = |kind: &str| wanted.kinds.as_deref().is_none_or(|kinds| kinds.split(',').any(|other| other.trim() == kind));

    let mut people = BTreeSet::new();
    // The server's own clock: a device's may be wrong.
    let mut out = json!({ "nowMicros": ai_spaces::now_micros() });
    if wants("forum") {
        out["posts"] = json!(posts(&state, &auth, &channel_id, cutoff, &mut people).await?);
    }
    if wants("wiki") {
        out["pages"] = json!(pages(&state, &channel_id, cutoff, &mut people).await?);
    }
    if wants("gallery") {
        out["pictures"] = json!(pictures(&state, &channel_id, cutoff, &mut people).await?);
    }
    // Together with what they did: a guest has no list of members to look them up in.
    let mut named = Vec::with_capacity(people.len());
    for id in people {
        if let Some(user) = state.wdb.get_user(id).await? {
            named.push(json!({ "id": id, "name": user.username, "isBot": state.is_bot_user(id).await }));
        }
    }
    out["people"] = json!(named);
    Ok(Json(out))
}

#[derive(Default)]
struct Answers {
    count: u64,
    solved: bool,
    /// When each was written, and by whom.
    by: Vec<(i64, u64)>,
}

async fn posts(state: &AppState, auth: &AuthUser, channel_id: &str, cutoff: Option<i64>, people: &mut BTreeSet<u64>) -> Result<Vec<Value>> {
    let (mut starters, mut answers) = (Vec::new(), HashMap::<String, Answers>::new());
    ForumProjection::each_live(&state.wdb.engine().projection_state(), channel_id, |post| {
        if ai_spaces::is_hidden(cutoff, post.created_at_micros) {
            return;
        }
        if post.is_thread_starter {
            starters.push(ForumPost::from(post));
        } else {
            let thread = answers.entry(post.thread_id).or_default();
            thread.count += 1;
            thread.solved |= post.is_solution;
            thread.by.push((post.created_at_micros, post.author_user_id));
        }
    })?;
    for thread in answers.values_mut() {
        thread.by.sort_unstable_by(|a, b| b.cmp(a));
    }
    let last_answer = |post: &ForumPost| answers.get(&post.thread_id).and_then(|thread| thread.by.first()).map(|(at, _)| *at);
    let touched = |post: &ForumPost| Some(post.created_at_micros).max(post.edited_at_micros).max(last_answer(post));
    starters.sort_by_cached_key(|post| (std::cmp::Reverse(touched(post)), post.post_id.clone()));
    // Before the scores: they look at every single vote.
    starters.truncate(POSTS);
    let scores = forum_votes::views(state, auth, channel_id, starters.clone()).await?;
    Ok(starters.iter().zip(scores).map(|(post, score)| {
        let none = Answers::default();
        let thread = answers.get(&post.thread_id).unwrap_or(&none);
        let mut repliers: Vec<u64> = Vec::new();
        for (_, by) in &thread.by {
            if repliers.len() < 3 && !repliers.contains(by) {
                repliers.push(*by);
            }
        }
        people.insert(post.author_user_id);
        people.extend(&repliers);
        json!({
            "threadId": post.thread_id,
            "title": post.title,
            "lines": lines(&post.body, 0),
            "authorUserId": post.author_user_id,
            "createdAtMicros": post.created_at_micros,
            "editedAtMicros": post.edited_at_micros,
            "votesUp": score["votes_up"],
            "votesDown": score["votes_down"],
            "replies": thread.count,
            "repliers": repliers,
            "lastReplyAtMicros": last_answer(post),
            "solved": thread.solved,
        })
    }).collect())
}

/// The latest piece of work on a page.
#[derive(Clone, Debug, PartialEq)]
struct Work {
    at: i64,
    /// Whoever saved last comes first.
    editors: Vec<u64>,
    saves: usize,
    /// The first line that is not what it was.
    line: usize,
}

/// A revision holds the text from before a save, and who saved when. A page that was only moved in
/// the list has one too, with the same text, and was not worked on. `None`: never since it was made.
fn latest_work(page: &WikiPage, revisions: &[WikiRevision]) -> Option<Work> {
    let mut work: Option<Work> = None;
    let mut earliest = i64::MAX;
    let (mut title, mut body) = (&page.title, &page.body);
    for before in revisions.iter().rev() {
        let changed = before.title != *title || before.body != *body;
        if changed {
            match &mut work {
                None => {
                    let line = body.lines().zip(before.body.lines()).take_while(|(now, then)| now == then).count();
                    work = Some(Work { at: before.created_at_micros, editors: vec![before.editor_user_id], saves: 1, line });
                }
                Some(work) if earliest - before.created_at_micros <= BURST_MICROS => {
                    work.saves += 1;
                    if !work.editors.contains(&before.editor_user_id) {
                        work.editors.push(before.editor_user_id);
                    }
                }
                Some(_) => break,
            }
            earliest = before.created_at_micros;
        }
        (title, body) = (&before.title, &before.body);
    }
    work
}

/// `latest_work` reads every earlier text of a page, and everybody in the room asks after each save.
/// Each save gives the page a later time, so an answer holds until then.
async fn work_on(state: &AppState, page: &WikiPage) -> Result<Option<Work>> {
    type Known = HashMap<(String, String), (i64, Option<Work>)>;
    static KNOWN: OnceLock<Mutex<Known>> = OnceLock::new();
    let known = || KNOWN.get_or_init(Default::default).lock().unwrap_or_else(PoisonError::into_inner);
    let key = (page.channel_id.clone(), page.page_id.clone());
    if let Some((at, work)) = known().get(&key) {
        if *at == page.updated_at_micros {
            return Ok(work.clone());
        }
    }
    let work = latest_work(page, &state.wdb.list_wiki_revisions(&page.channel_id, &page.page_id).await?);
    let mut known = known();
    if known.len() >= 2_000 {
        known.clear();
    }
    known.insert(key, (page.updated_at_micros, work.clone()));
    Ok(work)
}

async fn pages(state: &AppState, channel_id: &str, cutoff: Option<i64>, people: &mut BTreeSet<u64>) -> Result<Vec<Value>> {
    let mut pages = state.wdb.list_wiki_pages(channel_id).await?;
    pages.retain(|page| !ai_spaces::is_hidden(cutoff, page.created_at_micros));
    pages.sort_by_cached_key(|page| (std::cmp::Reverse(page.updated_at_micros), page.page_id.clone()));
    pages.truncate(PAGES);
    let mut out = Vec::with_capacity(pages.len());
    for page in &pages {
        let work = work_on(state, page).await?;
        people.insert(page.author_user_id);
        people.extend(work.iter().flat_map(|work| &work.editors));
        out.push(json!({
            "pageId": page.page_id,
            "title": page.title,
            "lines": lines(&page.body, work.as_ref().map_or(0, |work| work.line)),
            "authorUserId": page.author_user_id,
            "createdAtMicros": page.created_at_micros,
            "editedAtMicros": work.as_ref().map(|work| work.at),
            "editors": work.as_ref().map(|work| &work.editors),
            "edits": work.as_ref().map_or(0, |work| work.saves),
        }));
    }
    Ok(out)
}

async fn pictures(state: &AppState, channel_id: &str, cutoff: Option<i64>, people: &mut BTreeSet<u64>) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    for album in state.wdb.list_albums("channel", channel_id).await? {
        items.extend(state.wdb.list_items(&album.album_id).await?);
    }
    items.retain(|item| !ai_spaces::is_hidden(cutoff, item.created_at_micros));
    items.sort_by_cached_key(|item| (std::cmp::Reverse(item.created_at_micros), item.album_id.clone(), item.item_id.clone()));
    items.truncate(PICTURES);
    let mut comments = HashMap::<String, Vec<(i64, f32, f32)>>::new();
    GalleryFeedbackProjection::each_live(&state.wdb.engine().projection_state(), channel_id, |comment| {
        comments.entry(comment.work_id).or_default().push((comment.created_at_micros, comment.x_percent, comment.y_percent));
    })?;
    let mut out = Vec::with_capacity(items.len());
    for item in &items {
        // The id under which the gallery keeps what people say about it.
        let id = format!("album-{}-item-{}", item.album_id, item.item_id);
        let mut said = comments.remove(&id).unwrap_or_default();
        said.sort_unstable_by_key(|(at, ..)| std::cmp::Reverse(*at));
        let whole = albums::item_json_with_people(state, item).await;
        let by = whole["added_by"].as_i64().or(whole["uploaded_by"].as_i64()).filter(|by| *by > 0);
        people.extend(by.map(|by| by as u64));
        out.push(json!({
            "id": id,
            "url": whole["attachment_url"],
            "mime": whole["attachment_mime"],
            "name": whole["attachment_name"],
            "caption": whole["caption"],
            "spoiler": whole["spoiler"],
            "byUserId": by,
            "createdAtMicros": item.created_at_micros,
            "comments": said.len(),
            "pins": said.iter().take(5).map(|(_, x, y)| [x, y]).collect::<Vec<_>>(),
        }));
    }
    Ok(out)
}

/// Up to four lines with something in them, from line `from` on, or the last ones before it. What the
/// text hides between `||` is taken out before it is cut, or half a mark would show the rest.
fn lines(body: &str, from: usize) -> Vec<String> {
    let clean = hide_spoilers(body);
    let all: Vec<(&str, &str)> = body.lines().zip(clean.lines()).collect();
    let written = |(line, shown): &&(&str, &str)| line.chars().any(char::is_alphanumeric) && !shown.trim().is_empty();
    let mut found: Vec<_> = all.iter().skip(from).filter(written).take(4).collect();
    if found.is_empty() {
        found = all.iter().take(from).filter(written).rev().take(2).collect();
        found.reverse();
    }
    found.into_iter().map(|(_, shown)| shown.chars().take(300).collect()).collect()
}

/// A text with `•••` for each piece that it hides. Every line stays in its place.
pub(super) fn hide_spoilers(body: &str) -> String {
    replace_hidden(body, |what| format!("•••{}", "\n".repeat(what.matches('\n').count())))
}

/// The whole text with a dot for every character of what is hidden, marks included, so that a place
/// in it stays the same place.
pub(super) fn cover_spoilers(body: &str) -> String {
    replace_hidden(body, |what| what.chars().map(|c| if c == '\n' { c } else { '•' }).collect())
}

fn replace_hidden(body: &str, instead: impl Fn(&str) -> String) -> String {
    let (mut out, mut done) = (String::new(), 0);
    for (from, to) in hidden(body) {
        out.push_str(&body[done..from]);
        out.push_str(&instead(&body[from..to]));
        done = to;
    }
    out + &body[done..]
}

/// What can hold several lines and still stand between two `||` of the page: a block of code, a formula.
const MORE_LINES: [&str; 5] = ["```", "$$", "\\[", "\\(", "\\begin{"];
/// A cover that somebody typed as a tag, also behind a `<` or `>` in the quotes of that tag.
static TYPED_COVER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<[a-z](?:[^<]*|(?:"[^"]*"|'[^']*'|[^>"'])*)\bclass\b(?:[^<]*|(?:"[^"]*"|'[^']*'|[^>"'])*(?:"[^"]*|'[^']*)?)\bspoiler\b"#)
        .expect("a fixed pattern")
});

/// Where a text hides something, from mark to mark. The page knows exactly which marks count
/// (`markdown.ts`). Here it is whatever could be hidden there: a piece too much only shortens an
/// excerpt, and one too few would tell it. Goes through the text once, however long it is.
fn hidden(body: &str) -> Vec<(usize, usize)> {
    // Where a typed cover ends is the browser's to say, so the rest goes with it.
    let typed = TYPED_COVER.find(body).map(|tag| (tag.start(), body.len()));
    let end = body.rfind("||").map_or(0, |at| at + 2);
    let (mut found, mut at) = (Vec::new(), 0);
    for line in body.split_inclusive('\n') {
        let next = at + line.len();
        if let Some(first) = line.find("||") {
            if goes_on(line, first + 2, &body[next..]) {
                // At least one character between the marks.
                if end > at + first + 4 {
                    found.push((at + first, end));
                }
                break;
            }
            found.extend(pairs(line).into_iter().map(|(from, to)| (at + from, at + to)));
        }
        at = next;
    }
    let Some((cut, rest)) = typed else { return found };
    found.retain(|(from, _)| *from < cut);
    match found.last_mut() {
        Some(before) if before.1 > cut => before.1 = rest,
        _ => found.push((cut, rest)),
    }
    found
}

/// Code or a formula may be in there, and then a `||` may be no mark. The page's covers also end at the
/// rarer signs for a new line.
fn has_signs(part: &str) -> bool {
    part.trim_end().contains(['`', '$', '\\', '\r', '\u{2028}', '\u{2029}'])
}

/// A link to a page or to code: the page reads it first, and a `||` in its name is no mark.
fn has_links(line: &str) -> bool {
    line.contains("[[") || line.contains("^c/")
}

/// Whether something hidden in this line can go on below it. Its first `||` ends at `from`.
fn goes_on(line: &str, from: usize, below: &str) -> bool {
    let behind = &line[from..];
    let blank = |c: char| c.is_whitespace() || c == '>' || c == '\u{feff}';
    if MORE_LINES.iter().any(|begins| behind.contains(begins)) {
        return true;
    }
    // Marks at its end, and a block of code right under it. In `||it||` those are the marks that end it.
    let line = line.trim_end_matches(blank);
    line.ends_with("||")
        && (line.ends_with("||||") || has_links(line) || has_signs(behind) || behind.matches("||").count() % 2 == 0)
        && below.trim_start_matches(blank).starts_with("```")
}

/// What one line hides. With code, a formula or a link in it, or a `||` too many (somebody's name may hold
/// one), all between its first `||` and its last.
fn pairs(line: &str) -> Vec<(usize, usize)> {
    if has_signs(line) || has_links(line) || line.matches("||").count() % 2 == 1 {
        let all = line.find("||").zip(line.rfind("||")).filter(|(from, to)| *to > from + 2);
        return all.map(|(from, to)| (from, to + 2)).into_iter().collect();
    }
    let (mut found, mut at) = (Vec::new(), 0);
    while let Some(start) = line[at..].find("||").map(|start| at + start) {
        // At least one character, which may itself be a `|`.
        let Some(first) = line[start + 2..].chars().next() else { break };
        let inside = start + 2 + first.len_utf8();
        let Some(end) = line[inside..].find("||") else { break };
        at = inside + end + 2;
        found.push((start, at));
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(title: &str, body: &str) -> WikiPage {
        WikiPage {
            page_id: "p".into(), channel_id: "c".into(), title: title.into(), body: body.into(), author_user_id: 1,
            created_at_micros: 0, updated_at_micros: 0, is_deleted: false, parent_page_id: String::new(), slug: String::new(), order_index: 0,
        }
    }
    /// The text before a save, who saved, and the minute.
    fn before(body: &str, editor: u64, minute: i64) -> WikiRevision {
        WikiRevision {
            revision_id: minute.to_string(), page_id: "p".into(), channel_id: "c".into(), editor_user_id: editor, title: "T".into(),
            body: body.into(), summary: String::new(), created_at_micros: minute * 60_000_000,
        }
    }

    #[test]
    fn a_page_tells_its_latest_piece_of_work_and_where_the_text_changed() {
        assert_eq!(latest_work(&page("T", "a"), &[]), None);
        let history = [before("a\nb", 7, 1), before("a\nb\nc", 7, 100), before("a\nx\nc", 8, 110), before("a\ny\nc", 7, 120)];
        assert_eq!(latest_work(&page("T", "a\ny\nd"), &history), Some(Work { at: 120 * 60_000_000, editors: vec![7, 8], saves: 3, line: 2 }));
    }

    #[test]
    fn moving_a_page_in_the_list_is_no_work_on_it() {
        assert_eq!(latest_work(&page("T", "a"), &[before("a", 7, 5)]), None);
        let history = [before("a", 7, 5), before("b", 8, 6), before("b", 9, 300)];
        assert_eq!(latest_work(&page("T", "b"), &history).unwrap().editors, [7], "the move at 300 and the one at 6 changed no word");
        assert_eq!(latest_work(&page("New title", "b"), &history).unwrap().editors, [9]);
    }

    #[test]
    fn a_long_text_full_of_marks_takes_no_longer_than_any_other() {
        let began = std::time::Instant::now();
        for piece in ["||```", "||\n", "|| \n\n", "||`a`", "`a`", "$5 ||", "\\[", "<b class=", "<b \"", "||```\n"] {
            hide_spoilers(&format!("{}||", piece.repeat(200_000 / piece.len())));
        }
        assert!(began.elapsed().as_secs() < 20, "{:?}", began.elapsed());
    }

    #[test]
    fn a_short_text_starts_where_it_changed_and_never_shows_what_is_hidden() {
        assert_eq!(lines("# A\n\n---\nb\nc\nd\ne", 0), ["# A", "b", "c", "d"]);
        assert_eq!(lines("a\nb\nc", 1), ["b", "c"]);
        assert_eq!(lines("a\nb\nc", 9), ["b", "c"], "the end was cut off");
        assert!(lines("", 3).is_empty());
        assert_eq!(lines("It was ||the butler|| and ||his cat||.", 0), ["It was ••• and •••."]);
        assert_eq!(hide_spoilers("a || b"), "a || b");
        assert_eq!(hide_spoilers("|||x||"), "•••");
        assert_eq!(hide_spoilers("a ||b|| c\n||\nd||"), "a ••• c\n||\nd||");
        assert_eq!(cover_spoilers("é ||ab|| c\n||\nd||"), "é •••••• c\n||\nd||");
        // What the page draws covers over (`hiddenWords.test.ts`), and never a word of it here.
        for text in [
            "`a || b` and ||two||", "``a || b`` and ||two||", "$a || b$ and ||two||", "$$\na || b\n$$ ||two||", "\\(a || b\\) ||two||",
            "```\na || b\n``` ||two||", "||```\ntwo\n```||", "||\n```js\na || 1\ntwo\n```\n||", "> ||```js\n> a || 1\n> two```||",
            "||```\ntwo || 1```||\nlater", "||```\ntwo\nmore||\n\nafter", "||```\ntwo\n||```\nafter", "||see\u{a0}`two`||", "`a` ||`two` || b||",
            "It`s `a || b` that counts, not ||two||", "||one|| `a || b` ||two|| `c || d`", "||````\n```\na || 1\ntwo\n```\n````||",
            "<span class=\"spoiler\">two <span>two</span> two</span> a", "<SPAN class=spoiler>two",
            "<span title=\"a > b < c\" class=\"spoiler\">two</span>", "`a || b` ||```\ntwo\n```||", "||It was $5|| and $6 ||```\ntwo\n```||",
            "It cost $5 ||$$\ntwo\n$$||", "||\\[\ntwo\n\\]||", "||so \\begin{x}\ntwo\n\\end{x}||", "`a || b` ||\n> ```\ntwo\n```||",
            "a || b\u{2028}||two||", "a || b\r||two||", "||one||\r\n||two||\r\n", "|||\n```\ntwo\n```||", "<em class=\"spoiler\">two</em>",
            "See [[Home||start]] and ||two||", "[[Home||x]] ||\n```\ntwo\n```||", "||||\n```\ntwo\n```||", "||x|| ||||\n```\ntwo\n```||",
            "^c/src/app.ts|| and ||two||", "ask in #a||b about ||two||",
            "<span class=\"spoiler\">two <span>x</span> two", "||one|| <span class=\"spoiler\">two ||two</span> two|| two",
        ] {
            assert!(!hide_spoilers(text).contains("two"), "{text:?} {:?}", hide_spoilers(text));
            assert!(!cover_spoilers(text).contains("two"), "{text:?}");
            assert_eq!(cover_spoilers(text).chars().count(), text.chars().count());
            assert_eq!(hide_spoilers(text).matches('\n').count(), text.matches('\n').count());
            assert!(!lines(text, 0).concat().contains("two"), "{text:?}");
        }
        assert_eq!(hide_spoilers("run `a || b` here"), "run `a || b` here");
        assert_eq!(hide_spoilers("```\na || b\nc || d\n```"), "```\na || b\nc || d\n```");
        assert_eq!(hide_spoilers("||it||\n```\na || b\n```\nlater\n||it||"), "•••\n```\na || b\n```\nlater\n•••");
        assert_eq!(hide_spoilers("Run `make` for ||it||\n```sh\nmake\n```\nlater\n||it||"), "Run `make` for •••\n```sh\nmake\n```\nlater\n•••");
        assert_eq!(hide_spoilers("||```\nit\n```||\nlater ||it||"), "•••\n\n\n", "up to the last marks");
        assert_eq!(hide_spoilers("Vec<u8> and no spoiler, a || b"), "Vec<u8> and no spoiler, a || b");
        assert_eq!(hide_spoilers("||it||, and $$x$$"), "•••, and $$x$$");
        assert_eq!(hide_spoilers("a ||it|| c\r\n||it||\r\n"), "a ••• c\r\n•••\r\n");
        assert_eq!(lines("||```\ntwo\n```||\nafter", 0), ["after"]);
        assert_eq!(lines("||two||\nafter", 0), ["•••", "after"]);
        let long = format!("{}||the butler||", "a".repeat(295));
        assert!(!lines(&long, 0)[0].contains("the"));
        assert_eq!(lines(&"é".repeat(500), 0)[0].chars().count(), 300);
    }
}
