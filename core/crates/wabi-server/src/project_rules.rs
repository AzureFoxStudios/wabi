//! Looks twice a minute whether a Project's rules have something to do.
//!
//! It goes by what is stored, not by a signal, so nothing is lost while the server is
//! off: what happened in the last day is dealt with once it is back, and no older. Each
//! cause has a name, and the same cause never makes a second card.
use crate::{
    adapter::project_rules::{Cause, MADE_BY_RULE},
    channel_access,
    error::{AppError, Result},
    state::AppState,
};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::Duration,
};
use wabidb::projections::{
    project_decisions::ProjectDecisionRecord,
    project_reviews::{ProjectReviewRecord, VerdictKind},
    project_rules::{ProjectRuleRecord, RuleOutcome, RuleTrigger},
    project_tasks::ProjectTaskStep,
};

const EVERY: Duration = Duration::from_secs(30);
const DAY: i64 = 24 * 60 * 60 * 1_000_000;
const MINUTE: i64 = 60 * 1_000_000;

/// What a rule can go by, read once for a Project.
pub struct Facts {
    /// Every saved version of every card, in the order they were saved.
    pub history: Vec<ProjectTaskStep>,
    pub reviews: Vec<ProjectReviewRecord>,
    pub decisions: Vec<ProjectDecisionRecord>,
}

pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(EVERY);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            state.instance_operations.run(look(&state, chrono::Utc::now().timestamp_micros())).await;
        }
    });
}

/// One round over every rule that is on.
pub async fn look(state: &Arc<AppState>, now: i64) {
    let mut rooms: BTreeMap<String, Vec<ProjectRuleRecord>> = BTreeMap::new();
    let on = match state.wdb.project_rules_on() {
        Ok(on) => on,
        Err(error) => return tracing::warn!(%error, "[project-rules] the automations could not be read"),
    };
    for rule in on {
        if !matches!(rule.trigger, RuleTrigger::Form { .. }) {
            rooms.entry(rule.channel_id.clone()).or_default().push(rule);
        }
    }
    for (room, rules) in rooms {
        if let Err(error) = look_at(state, &room, rules, now).await {
            tracing::warn!(%error, "[project-rules] a project's automations could not run");
        }
    }
}

async fn look_at(state: &Arc<AppState>, room: &str, rules: Vec<ProjectRuleRecord>, now: i64) -> Result<()> {
    let facts = Facts { history: state.wdb.project_task_history(room)?, reviews: state.wdb.list_project_reviews(room)?, decisions: state.wdb.list_project_decisions(room)? };
    for rule in rules {
        for cause in causes(&rule, &facts, now) {
            if rule.runs.iter().any(|run| run.cause == cause.id) {
                continue;
            }
            let _membership = state.membership_gate.read().await;
            let may_write = may_run(state, &rule).await?;
            let assignee = still_there(state, &rule).await;
            match state.wdb.run_project_rule(&rule, cause, may_write, assignee).await {
                Ok(Some(done)) if done.runs.first().is_some_and(|run| run.outcome == RuleOutcome::Made) => {}
                // Dealt with, changed, enough for today, or off.
                Ok(_) => break,
                Err(error) => {
                    tracing::warn!(?error, "[project-rules] a card could not be made");
                    break;
                }
            }
        }
    }
    Ok(())
}

/// A rule does what the person who turned it on could do here now, and no more.
/// An error is not a no: the rule stays on and is tried again.
pub async fn may_run(state: &AppState, rule: &ProjectRuleRecord) -> Result<bool> {
    let Some(person) = rule.turned_on_by_user_id else { return Ok(false) };
    if crate::member_ai_wake::switched_off_or_banned(state, person).await? {
        return Ok(false);
    }
    match channel_access::require_participation(state, person as i64, &rule.channel_id).await {
        Ok(_) => Ok(true),
        Err(AppError::Forbidden(_) | AppError::NotFound(_) | AppError::Restricted { .. }) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Whom the card goes to, if they are still in the Project.
pub async fn still_there(state: &AppState, rule: &ProjectRuleRecord) -> Option<u64> {
    let assignee = rule.card.assignee_user_id?;
    channel_access::is_member(state, assignee as i64, &rule.channel_id).await.unwrap_or(false).then_some(assignee)
}

/// What happened since the rule was turned on, at most a day back.
pub fn causes(rule: &ProjectRuleRecord, facts: &Facts, now: i64) -> Vec<Cause> {
    let since = rule.since_micros.max(now - DAY);
    let new = |at: i64| at > since && at <= now;
    let cause = |id: String, title: &str| Cause { id, title: title.to_owned(), details: String::new(), by_user_id: None };
    let mut found = vec![];
    match &rule.trigger {
        RuleTrigger::Schedule { weekdays, minute_of_day, utc_offset_minutes } => {
            let offset = i64::from(*utc_offset_minutes) * MINUTE;
            let (first, last) = ((since + offset).div_euclid(DAY), (now + offset).div_euclid(DAY));
            for day in first..=last {
                let at = day * DAY + i64::from(*minute_of_day) * MINUTE - offset;
                // The first of January 1970 was a Thursday.
                if new(at) && weekdays.contains(&((day + 3).rem_euclid(7) as u8)) {
                    found.push(cause(format!("schedule:{at}"), &rule.name));
                }
            }
        }
        RuleTrigger::CardFinished { title_has } => {
            let words = title_has.to_lowercase();
            for (card, before) in closings(facts).into_iter().filter(|(card, _)| new(card.updated_at_micros)) {
                // Or finishing "Check the roof" would ask to check the check.
                let own = card.task_id.starts_with(MADE_BY_RULE);
                if !own && card.status == "done" && before.is_none_or(|before| before.status != "done") && card.title.to_lowercase().contains(words.trim()) {
                    found.push(cause(format!("finished:{}:{}", card.task_id, card.revision), &card.title));
                }
            }
        }
        RuleTrigger::CardReady => {
            let mut latest: HashMap<&str, &ProjectTaskStep> = HashMap::new();
            for card in &facts.history {
                latest.insert(&card.task_id, card);
            }
            let mut closed_at: HashMap<&str, i64> = HashMap::new();
            for (card, _) in closings(facts) {
                closed_at.insert(&card.task_id, card.updated_at_micros);
            }
            for card in latest.values().filter(|card| !card.waits_on_task_ids.is_empty() && matches!(card.status.as_str(), "todo" | "ideas") && !card.is_archived) {
                let free = card.waits_on_task_ids.iter().all(|id| latest.get(id.as_str()).is_none_or(|other| other.is_closed()));
                // The last one that closed is what made it ready, so two in a row are one cause.
                let last = card.waits_on_task_ids.iter().filter_map(|id| closed_at.get(id.as_str())).max().copied();
                if let Some(last) = last.filter(|at| free && new(*at)) {
                    found.push(cause(format!("ready:{}:{last}", card.task_id), &card.title));
                }
            }
        }
        RuleTrigger::CardDue { days_before } => {
            let mut latest: BTreeMap<&str, &ProjectTaskStep> = BTreeMap::new();
            for card in &facts.history {
                latest.insert(&card.task_id, card);
            }
            for card in latest.values().filter(|card| !card.is_closed() && !card.task_id.starts_with(MADE_BY_RULE)) {
                if let Some(due) = card.due_date_millis.filter(|due| new(due * 1000 - i64::from(*days_before) * DAY)) {
                    found.push(cause(format!("due:{}:{due}", card.task_id), &card.title));
                }
            }
        }
        RuleTrigger::ReviewApproved | RuleTrigger::ReviewChangesRequested => {
            let wanted = if rule.trigger == RuleTrigger::ReviewApproved { VerdictKind::Approve } else { VerdictKind::RequestChanges };
            for review in &facts.reviews {
                for said in review.verdicts.iter().filter(|said| !said.by_ai && said.verdict == wanted && new(said.at_micros)) {
                    found.push(cause(format!("review:{}:{}", review.review_id, said.at_micros), &review.title));
                }
            }
        }
        RuleTrigger::DecisionAgreed => {
            for made in facts.decisions.iter().filter(|made| matches!(made.state, wabidb::projections::project_decisions::DecisionState::Approved | wabidb::projections::project_decisions::DecisionState::Replaced)) {
                if made.decided_at_micros.is_some_and(new) {
                    found.push(cause(format!("decision:{}", made.decision_id), &made.question));
                }
            }
        }
        // Set off by whoever fills it in.
        RuleTrigger::Form { .. } => {}
    }
    found
}

/// The versions in which a card was closed, with the one before.
fn closings(facts: &Facts) -> Vec<(&ProjectTaskStep, Option<&ProjectTaskStep>)> {
    let mut before: HashMap<&str, &ProjectTaskStep> = HashMap::new();
    let mut found = vec![];
    for card in &facts.history {
        let old = before.insert(&card.task_id, card);
        let changed = old.is_none_or(|old| !old.is_closed() || old.status != card.status);
        if card.is_closed() && changed {
            found.push((card, old));
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wabidb::projections::project_tasks::ProjectTaskRecord;

    fn rule(trigger: serde_json::Value, since: i64) -> ProjectRuleRecord {
        serde_json::from_value(json!({
            "ruleId": "r", "channelId": "c", "name": "Bins", "state": "on", "trigger": trigger, "card": {"title": "{title}", "priority": "medium"},
            "madeByUserId": 1, "turnedOnByUserId": 1, "sinceMicros": since, "createdAtMicros": 0, "updatedAtMicros": 0, "revision": 1
        })).unwrap()
    }
    fn card(id: &str, revision: u64, status: &str, at: i64, more: serde_json::Value) -> ProjectTaskStep {
        let mut row = json!({
            "taskId": id, "channelId": "c", "title": id, "description": "", "status": status, "priority": "medium", "dueDateMillis": null, "assigneeUserId": null,
            "createdByUserId": 1, "updatedByUserId": 1, "createdAtMicros": 0, "updatedAtMicros": at, "revision": revision, "isArchived": false
        });
        for (key, value) in more.as_object().unwrap() {
            row[key] = value.clone();
        }
        serde_json::from_value::<ProjectTaskRecord>(row).unwrap().into()
    }
    fn facts(history: Vec<ProjectTaskStep>) -> Facts {
        Facts { history, reviews: vec![], decisions: vec![] }
    }
    fn titles(rule: &ProjectRuleRecord, facts: &Facts, now: i64) -> Vec<String> {
        causes(rule, facts, now).into_iter().map(|cause| cause.title).collect()
    }

    #[test]
    fn a_time_of_the_week_is_the_time_where_it_was_set() {
        // Monday, 28 December 2026, 08:00 in Bangkok is 01:00 in London.
        let at = chrono::DateTime::parse_from_rfc3339("2026-12-28T08:00:00+07:00").unwrap().timestamp_micros();
        let monday = |since| rule(json!({"kind": "schedule", "weekdays": [0], "minuteOfDay": 480, "utcOffsetMinutes": 420}), since);
        let none = facts(vec![]);
        assert!(causes(&monday(at - DAY), &none, at - 1).is_empty());
        assert_eq!(causes(&monday(at - DAY), &none, at)[0].id, format!("schedule:{at}"));
        assert_eq!(causes(&monday(at - DAY), &none, at + 60 * MINUTE).len(), 1, "the same one, found again");
        assert!(causes(&monday(at + 1), &none, at + MINUTE).is_empty(), "turned on just after");
        assert!(causes(&monday(0), &none, at + DAY + 1).is_empty(), "off for more than a day: not made up for");
        let sunday = rule(json!({"kind": "schedule", "weekdays": [6], "minuteOfDay": 1380, "utcOffsetMinutes": -300}), at - DAY);
        let late = chrono::DateTime::parse_from_rfc3339("2026-12-27T23:00:00-05:00").unwrap().timestamp_micros();
        assert_eq!(causes(&sunday, &none, late).len(), 1);
    }

    #[test]
    fn finishing_a_card_counts_once_and_a_rules_own_cards_never() {
        let all = facts(vec![
            card("roof", 1, "todo", 1, json!({})), card("roof", 2, "done", 10, json!({})), card("roof", 3, "done", 20, json!({})),
            card("tiles", 1, "todo", 1, json!({})), card("tiles", 2, "scrapped", 12, json!({})),
            card("task_auto_x", 1, "todo", 5, json!({})), card("task_auto_x", 2, "done", 15, json!({})),
        ]);
        let any = json!({"kind": "card_finished"});
        assert_eq!(titles(&rule(any.clone(), 2), &all, 30), ["roof"]);
        assert!(titles(&rule(any, 10), &all, 30).is_empty(), "before it was turned on");
        assert!(titles(&rule(json!({"kind": "card_finished", "titleHas": "Door"}), 2), &all, 30).is_empty());
        assert_eq!(titles(&rule(json!({"kind": "card_finished", "titleHas": "ROO"}), 2), &all, 30), ["roof"]);
    }

    #[test]
    fn a_card_is_ready_when_the_last_it_waited_for_is_closed() {
        let start = vec![card("a", 1, "todo", 1, json!({})), card("b", 1, "todo", 1, json!({})), card("floor", 1, "todo", 1, json!({"waitsOnTaskIds": ["a", "b"]}))];
        let ready = rule(json!({"kind": "card_ready"}), 2);
        let mut one = start.clone();
        one.push(card("a", 2, "done", 10, json!({})));
        assert!(titles(&ready, &facts(one.clone()), 30).is_empty());
        one.push(card("b", 2, "scrapped", 11, json!({})));
        assert_eq!(titles(&ready, &facts(one), 30), ["floor"]);
    }

    #[test]
    fn a_due_day_that_moves_counts_again() {
        let day = 24 * 60 * 60 * 1000;
        let due = |millis: i64| facts(vec![card("roof", 1, "todo", 1, json!({"dueDateMillis": millis}))]);
        let before = rule(json!({"kind": "card_due", "daysBefore": 1}), 5 * DAY);
        assert_eq!(causes(&before, &due(6 * day + 1), 5 * DAY + 2_000).len(), 1);
        assert!(causes(&before, &due(8 * day), 5 * DAY + 2_000).is_empty());
        assert_ne!(causes(&before, &due(6 * day + 1), 5 * DAY + 2_000)[0].id, causes(&before, &due(6 * day + 2), 5 * DAY + 2_000)[0].id);
    }
}
