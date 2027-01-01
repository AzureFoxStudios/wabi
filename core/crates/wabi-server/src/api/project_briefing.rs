//! Where a Project stands and what moved since somebody last looked.
//!
//! Put together from what is stored in this one Project at the moment of asking:
//! its cards and their saved versions, its decisions, wiki and forum. No AI writes
//! it, nothing is kept, and it holds nothing of another room. "In progress" is
//! what the card says; whether somebody works on it at this minute is not known.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::{
        project_decisions::{DecisionState, ProjectDecisionRecord},
        project_reviews::{ProjectReviewRecord, ReviewState},
        project_tasks::{ProjectTaskRecord, ProjectTaskStep},
    },
};

use super::project_tasks::require_project;
use crate::{
    ai_spaces::is_hidden,
    auth_extractor::AuthUser,
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

/// How many rows one part holds. The total beside it says how many there are.
const ROWS: usize = 50;
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/{channel_id}/briefing", get(briefing))
}

/// What the waiting of one card for another needs to know of a card: whole cards
/// have it, and cards read without their texts.
pub(crate) trait Waits {
    fn id(&self) -> &str;
    fn closed(&self) -> bool;
    fn waits_on(&self) -> &[String];
}
impl Waits for ProjectTaskRecord {
    fn id(&self) -> &str { &self.task_id }
    fn closed(&self) -> bool { self.is_closed() }
    fn waits_on(&self) -> &[String] { &self.waits_on_task_ids }
}
impl Waits for ProjectTaskStep {
    fn id(&self) -> &str { &self.task_id }
    fn closed(&self) -> bool { self.is_closed() }
    fn waits_on(&self) -> &[String] { &self.waits_on_task_ids }
}

/// The cards of a Project and what each waits for.
pub(crate) struct Links<'a, C = ProjectTaskRecord> {
    by_id: HashMap<&'a str, &'a C>,
    waiting: HashMap<&'a str, Vec<&'a str>>,
}

impl<'a, C: Waits> Links<'a, C> {
    pub(crate) fn of(tasks: &'a [C]) -> Self {
        let by_id: HashMap<_, _> = tasks.iter().map(|task| (task.id(), task)).collect();
        let mut waiting: HashMap<&str, Vec<&str>> = HashMap::new();
        for task in tasks.iter().filter(|task| !task.closed()) {
            for id in task.waits_on() {
                waiting.entry(id).or_default().push(task.id());
            }
        }
        Self { by_id, waiting }
    }

    /// What `task` still waits for. A card that is gone holds nobody up.
    pub(crate) fn still_waiting_on(&self, task: &ProjectTaskRecord) -> Vec<&'a C> {
        task.waits_on_task_ids.iter().filter_map(|id| self.by_id.get(id.as_str()).copied()).filter(|other| !other.closed()).collect()
    }

    /// The open cards that wait for `task`.
    pub(crate) fn waited_for_by(&self, task: &ProjectTaskRecord) -> &[&'a str] {
        self.waiting.get(task.task_id.as_str()).map(Vec::as_slice).unwrap_or_default()
    }

    /// The same two as fields of a card that is sent out.
    pub(crate) fn add_to(&self, value: &mut Value, task: &ProjectTaskRecord) {
        value["waitsOnTaskIds"] = json!(task.waits_on_task_ids);
        value["stillWaitingOn"] = json!(self.still_waiting_on(task).iter().map(|other| other.id()).collect::<Vec<_>>());
        value["waitedForBy"] = json!(self.waited_for_by(task));
    }
}

fn rank(priority: &str) -> u8 {
    match priority {
        "urgent" => 0,
        "high" => 1,
        "medium" => 2,
        _ => 3,
    }
}

pub(super) fn line(task: &ProjectTaskRecord) -> Value {
    json!({
        "taskId": task.task_id, "title": task.title, "status": task.status, "priority": task.priority, "revision": task.revision,
        "assigneeUserId": task.assignee_user_id, "dueDateMillis": task.due_date_millis, "updatedAtMicros": task.updated_at_micros,
    })
}

/// Why nobody should start a card now.
enum Held {
    Waits,
    Blocked,
    Decision,
}

fn held(task: &ProjectTaskRecord, links: &Links) -> Option<Held> {
    if !links.still_waiting_on(task).is_empty() {
        Some(Held::Waits)
    } else if task.blocked_reason.is_some() {
        Some(Held::Blocked)
    } else if task.decision.is_some() {
        Some(Held::Decision)
    } else {
        None
    }
}

/// The cards `me` could start or go on with now, the best one first: finish what is
/// yours, then what is most urgent, holds up most others and is due soonest, then the
/// oldest. The overview of a board (boardNext.ts) has the same order, without putting
/// started cards first.
pub(crate) fn ready<'a>(tasks: &'a [ProjectTaskRecord], links: &Links, me: u64) -> Vec<&'a ProjectTaskRecord> {
    let mut cards: Vec<_> = tasks
        .iter()
        .filter(|task| match task.assignee_user_id {
            Some(holder) => holder == me && matches!(task.status.as_str(), "todo" | "in_progress"),
            None => matches!(task.status.as_str(), "todo" | "in_progress"),
        })
        .filter(|task| !task.is_closed() && held(task, links).is_none())
        .collect();
    cards.sort_by_key(|task| {
        (
            task.assignee_user_id != Some(me),
            task.status != "in_progress",
            rank(&task.priority),
            std::cmp::Reverse(links.waited_for_by(task).len()),
            task.due_date_millis.unwrap_or(i64::MAX),
            task.created_at_micros,
        )
    });
    cards
}

/// `ready` as an AI or a page reads it, with a count of what is held up and why.
pub(crate) fn next_cards(tasks: &[ProjectTaskRecord], me: u64) -> (Vec<Value>, Value) {
    next_cards_for(tasks, me, None)
}

// Bots may resume work. Catch up offers only new starts, after applying the
// same visibility cutoff to reviews as to the rest of the briefing.
fn next_cards_for(tasks: &[ProjectTaskRecord], me: u64, open_reviews: Option<&HashSet<&str>>) -> (Vec<Value>, Value) {
    let links = Links::of(tasks);
    let mut candidates = ready(tasks, &links, me);
    if let Some(pending) = open_reviews {
        candidates.retain(|task| task.status == "todo" && !pending.contains(task.task_id.as_str()));
        // Stable within each group, before the per-section response limit.
        // The page reads the same tag, in any case (boardNext.ts).
        let must = |title: &str| title.trim_start().get(..10).is_some_and(|tag| tag.eq_ignore_ascii_case("[JAM MUST]"));
        candidates.sort_by_key(|task| !must(&task.title));
    }
    let rows = candidates
        .into_iter()
        .map(|task| {
            let mut row = line(task);
            row["yours"] = json!(task.assignee_user_id == Some(me));
            row["waitedForBy"] = json!(links.waited_for_by(task));
            row
        })
        .collect();
    let (mut waits, mut blocked, mut decision, mut others) = (0, 0, 0, 0);
    for task in tasks.iter().filter(|task| !task.is_closed() && task.status != "ideas") {
        if task.assignee_user_id.is_some_and(|holder| holder != me) {
            others += 1;
            continue;
        }
        match held(task, &links) {
            Some(Held::Waits) => waits += 1,
            Some(Held::Blocked) => blocked += 1,
            Some(Held::Decision) => decision += 1,
            None => {}
        }
    }
    (rows, json!({"waitForOtherCards": waits, "blocked": blocked, "needADecision": decision, "heldByOthers": others}))
}

/// What became of one card between two of its saved versions. Several edits that
/// cancel each other out are no news.
fn became(before: Option<&ProjectTaskStep>, now: &ProjectTaskStep) -> Vec<&'static str> {
    let mut news = vec![];
    let Some(before) = before else {
        news.push("created");
        match now.status.as_str() {
            "done" => news.push("finished"),
            "in_progress" => news.push("started"),
            _ => {}
        }
        return news;
    };
    if before.status != now.status {
        news.push(match now.status.as_str() {
            "done" => "finished",
            "scrapped" => "set_aside",
            "archived" => "archived",
            _ if before.is_closed() => "reopened",
            "in_progress" => "started",
            _ => "moved_back",
        });
    }
    if before.assignee_user_id != now.assignee_user_id {
        news.push(if now.assignee_user_id.is_some() { "assigned" } else { "let_go" });
    }
    if before.blocked_reason.is_none() && now.blocked_reason.is_some() {
        news.push("blocked");
    }
    if before.blocked_reason.is_some() && now.blocked_reason.is_none() {
        news.push("unblocked");
    }
    if now.decision.is_some() && before.decision != now.decision {
        news.push("asks");
    }
    if before.decision.is_some() && now.decision.is_none() {
        news.push("answered");
    }
    if before.waits_on_task_ids != now.waits_on_task_ids {
        news.push("order_changed");
    }
    // A person's estimate is not told to an AI, and that it changed is not either.
    let same = before.texts == now.texts && before.title == now.title && before.due_date_millis == now.due_date_millis && before.priority == now.priority;
    if news.is_empty() && !same {
        news.push("edited");
    }
    news
}

/// One row for each card that changed after `since`, the latest first.
fn changes(history: &[ProjectTaskStep], since: i64) -> Vec<Value> {
    let mut cards: BTreeMap<&str, (Option<&ProjectTaskStep>, Option<&ProjectTaskStep>, HashSet<u64>)> = BTreeMap::new();
    for version in history {
        let (before, now, people) = cards.entry(&version.task_id).or_default();
        let slot = if version.updated_at_micros > since {
            people.insert(version.updated_by_user_id);
            now
        } else {
            before
        };
        if slot.is_none_or(|kept| kept.revision < version.revision) {
            *slot = Some(version);
        }
    }
    let mut rows: Vec<_> = cards
        .into_values()
        .filter_map(|(before, now, people)| {
            let now = now?;
            let news = became(before, now);
            (!news.is_empty()).then(|| {
                let mut by: Vec<_> = people.into_iter().collect();
                by.sort_unstable();
                (now.updated_at_micros, json!({"taskId": now.task_id, "title": now.title, "status": now.status, "assigneeUserId": now.assignee_user_id, "news": news, "byUserIds": by, "atMicros": now.updated_at_micros}))
            })
        })
        .collect();
    rows.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    rows.into_iter().map(|(_, row)| row).collect()
}

fn part(rows: Vec<Value>) -> Value {
    let total = rows.len();
    json!({"items": rows.into_iter().take(ROWS).collect::<Vec<_>>(), "total": total})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Since {
    since_micros: Option<i64>,
}

pub(super) async fn briefing(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<Since>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    // What people wrote while this was a human space stays hidden from an AI account.
    let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
    require_project(&state, &channel_id).await?;
    let now = chrono::Utc::now().timestamp_micros();
    let since = query.since_micros.unwrap_or(now - DAY_MICROS);
    if since < 0 {
        return Err(AppError::BadRequest("sinceMicros must be a time".into()));
    }
    let me = auth.user_id as u64;
    let tasks = state.wdb.list_project_tasks(&channel_id)?;
    let links = Links::of(&tasks);
    let open: Vec<_> = tasks.iter().filter(|task| !task.is_closed()).collect();

    let mut questions: Vec<_> = open.iter().filter(|task| task.decision.is_some()).collect();
    questions.sort_by_key(|task| task.decision.as_ref().and_then(|asked| asked.deadline_millis).unwrap_or(i64::MAX));
    let questions = questions
        .into_iter()
        .map(|task| {
            let mut row = line(task);
            row["decision"] = json!(task.decision);
            row
        })
        .collect();
    let mut stuck: Vec<_> = open.iter().filter(|task| task.blocked_reason.is_some() || !links.still_waiting_on(task).is_empty()).collect();
    // Your own first in both: only the first ROWS of them are sent.
    stuck.sort_by_key(|task| (task.assignee_user_id != Some(me), rank(&task.priority), task.due_date_millis.unwrap_or(i64::MAX)));
    let blocked = stuck
        .into_iter()
        .map(|task| {
            let mut row = line(task);
            row["blockedReason"] = json!(task.blocked_reason);
            row["waitsOn"] = json!(links.still_waiting_on(task).into_iter().map(line).collect::<Vec<_>>());
            row
        })
        .collect();
    let mut working: Vec<_> = open.iter().filter(|task| task.status == "in_progress").collect();
    working.sort_by_key(|task| (task.assignee_user_id != Some(me), std::cmp::Reverse(task.updated_at_micros)));

    let mut decisions = state.wdb.list_project_decisions(&channel_id)?;
    decisions.retain(|row| !is_hidden(cutoff, row.created_at_micros));
    let of = |wanted: &dyn Fn(&ProjectDecisionRecord) -> bool| part(decisions.iter().filter(|row| wanted(row)).map(|row| json!(row)).collect());
    let mut reviews = state.wdb.list_project_reviews(&channel_id)?;
    reviews.retain(|row| !is_hidden(cutoff, row.created_at_micros));
    let pending = reviews.iter().filter(|row| row.state == ReviewState::Open).filter_map(|row| row.task_id.as_deref()).collect();
    let (ready, held_up) = next_cards_for(&tasks, me, Some(&pending));
    let of_reviews = |wanted: &dyn Fn(&ProjectReviewRecord) -> bool| {
        part(
            reviews
                .iter()
                .filter(|row| wanted(row))
                .map(|row| {
                    json!({
                        "reviewId": row.review_id, "title": row.title, "kind": row.kind, "state": row.state, "round": row.round,
                        "askedByUserId": row.asked_by_user_id, "askedByAi": row.asked_by_ai, "taskId": row.task_id,
                        "updatedAtMicros": row.updated_at_micros, "revision": row.revision, "wentInWith": row.went_in_with,
                    })
                })
                .collect(),
        )
    };
    let mut pages: Vec<_> = state.wdb.list_wiki_pages(&channel_id).await?.into_iter().filter(|page| !page.is_deleted && page.updated_at_micros > since && !is_hidden(cutoff, page.created_at_micros)).collect();
    pages.sort_by_key(|page| std::cmp::Reverse(page.updated_at_micros));
    let pages = pages
        .into_iter()
        .map(|page| json!({"pageId": page.page_id, "title": page.title, "isNew": page.created_at_micros > since, "updatedAtMicros": page.updated_at_micros}))
        .collect();
    let threads = threads(&state, &channel_id, since, cutoff).await?;

    let out = json!({
        "sinceMicros": since,
        "asOfMicros": now,
        "questions": part(questions),
        "suggestions": of(&|row| row.state == DecisionState::Suggested),
        "reviews": of_reviews(&|row| row.state == ReviewState::Open),
        "reviewed": of_reviews(&|row| (matches!(row.state, ReviewState::Approved | ReviewState::ChangesRequested) || row.went_in_with.is_some()) && row.updated_at_micros > since),
        "ready": part(ready),
        "heldUp": held_up,
        "blocked": part(blocked),
        "inProgress": part(working.into_iter().map(|task| line(task)).collect()),
        "changes": part(changes(&state.wdb.project_task_history(&channel_id)?, since)),
        "decided": of(&|row| row.state != DecisionState::Suggested && row.state != DecisionState::Replaced && row.decided_at_micros.is_some_and(|at| at > since)),
        "pages": part(pages),
        "threads": part(threads),
    });
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, people_in(&out)).await;
    }
    Ok(Json(out))
}

/// Threads with something new, the latest first.
async fn threads(state: &AppState, channel_id: &str, since: i64, cutoff: Option<i64>) -> Result<Vec<Value>> {
    let mut rows = vec![];
    for thread in state.wdb.list_forum_threads(channel_id).await? {
        if is_hidden(cutoff, thread.created_at_micros) {
            continue;
        }
        let posts = state.wdb.list_forum_posts(channel_id, &thread.thread_id).await?;
        let new: Vec<_> = posts.iter().filter(|post| post.created_at_micros > since).collect();
        let Some(last) = new.iter().map(|post| post.created_at_micros).max() else { continue };
        rows.push((last, json!({
            "threadId": thread.thread_id, "title": thread.title, "isNew": thread.created_at_micros > since,
            "newPosts": new.len(), "lastPostAtMicros": last,
        })));
    }
    rows.sort_by_key(|(last, _)| std::cmp::Reverse(*last));
    Ok(rows.into_iter().map(|(_, row)| row).collect())
}

/// Every account a briefing names, for a guest's page.
fn people_in(value: &Value) -> Vec<i64> {
    match value {
        Value::Array(items) => items.iter().flat_map(people_in).collect(),
        Value::Object(fields) => fields
            .iter()
            .flat_map(|(key, value)| match key.as_str() {
                "assigneeUserId" | "suggestedByUserId" | "decidedByUserId" | "askedByUserId" => value.as_i64().into_iter().collect(),
                "byUserIds" => value.as_array().into_iter().flatten().filter_map(Value::as_i64).collect(),
                _ => people_in(value),
            })
            .collect(),
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: &str, status: &str, waits: &[&str]) -> ProjectTaskRecord {
        serde_json::from_value(json!({
            "taskId": id, "channelId": "c", "title": id, "description": "", "status": status, "priority": "medium",
            "dueDateMillis": null, "assigneeUserId": null, "createdByUserId": 1, "updatedByUserId": 1,
            "createdAtMicros": 1, "updatedAtMicros": 10, "revision": 1, "isArchived": status == "archived", "waitsOnTaskIds": waits,
        }))
        .unwrap()
    }
    fn ids(rows: &[Value]) -> Vec<&str> {
        rows.iter().map(|row| row["taskId"].as_str().unwrap()).collect()
    }

    #[test]
    fn briefing_excludes_resumable_and_review_work_before_limiting() {
        let mut tasks = vec![card("active", "in_progress", &[]), card("review", "todo", &[])];
        tasks.extend((0..ROWS).map(|i| card(&i.to_string(), "todo", &[])));
        tasks.push(card("[Jam must] export", "todo", &[]));
        assert_eq!(ids(&next_cards(&tasks, 7).0)[0], "active");
        let (rows, _) = next_cards_for(&tasks, 7, Some(&HashSet::from(["review"])));
        assert_eq!(rows.len(), ROWS + 1);
        assert_eq!(ids(&rows)[0], "[Jam must] export");
        assert!(!ids(&rows).contains(&"review"));
        assert!(!ids(&rows).contains(&"active"));
    }

    #[test]
    fn a_card_is_ready_when_everything_it_waits_for_is_closed() {
        let mut tasks = vec![card("dig", "todo", &[]), card("plant", "todo", &["dig"]), card("water", "todo", &["plant", "gone"])];
        assert_eq!(ids(&next_cards(&tasks, 7).0), ["dig"]);
        assert_eq!(next_cards(&tasks, 7).1["waitForOtherCards"], 2);
        for closed in ["done", "scrapped", "archived"] {
            tasks[0].status = closed.into();
            assert_eq!(ids(&next_cards(&tasks, 7).0), ["plant"], "{closed}");
        }
    }

    #[test]
    fn the_next_card_is_your_own_then_urgent_then_the_one_that_frees_most() {
        let mut tasks = vec![card("plain", "todo", &[]), card("due", "todo", &[]), card("frees", "todo", &[]), card("later", "todo", &["frees"]), card("urgent", "todo", &[]), card("mine", "todo", &[]), card("theirs", "todo", &[]), card("idea", "ideas", &[]), card("asks", "todo", &[]), card("stuck", "todo", &[])];
        tasks[1].due_date_millis = Some(1);
        tasks[4].priority = "urgent".into();
        tasks[5].assignee_user_id = Some(7);
        tasks[6].assignee_user_id = Some(8);
        tasks[8].decision = Some(wabidb::projections::project_tasks::TaskDecision { question: "Q".into(), fallback: String::new(), deadline_millis: None });
        tasks[9].blocked_reason = Some("Rain".into());
        let (rows, held_up) = next_cards(&tasks, 7);
        assert_eq!(ids(&rows), ["mine", "urgent", "frees", "due", "plain"]);
        assert_eq!(held_up, json!({"waitForOtherCards": 1, "blocked": 1, "needADecision": 1, "heldByOthers": 1}));
    }

    #[test]
    fn only_what_is_different_after_all_edits_is_news() {
        let version = |id: &str, revision: u64, at: i64, status: &str| ProjectTaskRecord { revision, updated_at_micros: at, ..card(id, status, &[]) };
        let mut estimated = version("estimate", 2, 60, "todo");
        estimated.human_estimate_minutes = Some(30);
        let history = [
            version("old", 1, 5, "todo"),
            version("back", 1, 5, "todo"), version("back", 2, 50, "done"), version("back", 3, 55, "todo"),
            version("done", 1, 5, "in_progress"), version("done", 2, 70, "done"),
            version("new", 1, 80, "todo"),
            version("estimate", 1, 5, "todo"), estimated,
            version("words", 1, 5, "todo"), ProjectTaskRecord { notes: "Ring twice".into(), ..version("words", 2, 65, "todo") },
        ].map(ProjectTaskStep::from);
        let rows = changes(&history, 40);
        assert_eq!(ids(&rows), ["new", "done", "words"]);
        assert_eq!(rows[0]["news"], json!(["created"]));
        assert_eq!(rows[1]["news"], json!(["finished"]));
        assert_eq!(rows[2]["news"], json!(["edited"]));
    }
}
