//! Saves the rules of a Project and the one card that each run makes.
use wabidb::{
    error::WabiError,
    projections::{
        project_rules::{encode_event, ProjectRuleProjection, ProjectRuleRecord, RuleCard, RuleOutcome, RuleRun, RuleState, RuleTrigger, SavedRule, EVENT},
        project_tasks::ProjectTaskRecord,
    },
};

use super::{now_micros, WdbAdapter};

/// Cards made by a rule carry this, and set off no rule themselves. So no two rules
/// can keep each other going.
pub const MADE_BY_RULE: &str = "task_auto_";
const MOST_RULES: usize = 50;
/// One rule makes at most this many cards in a day; a form, filled in by people, more.
pub const MOST_A_DAY: usize = 20;
pub const MOST_FORMS_A_DAY: usize = 100;
const KEPT_RUNS: usize = 50;
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;

#[derive(Debug, Clone)]
pub struct RuleFields {
    pub name: String,
    pub trigger: RuleTrigger,
    pub card: RuleCard,
}

#[derive(Debug)]
pub enum RuleWriteError {
    Storage(WabiError),
    NotFound,
    Changed(&'static str),
    Invalid(&'static str),
}

impl From<WabiError> for RuleWriteError {
    fn from(error: WabiError) -> Self {
        Self::Storage(error)
    }
}

/// What set a rule off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cause {
    pub id: String,
    pub title: String,
    /// The text of a filled in form.
    pub details: String,
    pub by_user_id: Option<u64>,
}

/// What a card takes as its description, and again as its notes.
const CARD_TEXT: usize = 16_000;
/// As much as a form's answers can be, with the automation's own text, to fit on one card.
pub const MOST_ANSWERED: usize = 2 * CARD_TEXT;

const CHANGED: &str = "This automation changed; reload to see it";

impl WdbAdapter {
    pub fn list_project_rules(&self, channel_id: &str) -> wabidb::error::Result<Vec<ProjectRuleRecord>> {
        ProjectRuleProjection::list(&self.engine.projection_state(), channel_id)
    }

    pub fn get_project_rule(&self, channel_id: &str, id: &str) -> wabidb::error::Result<Option<ProjectRuleRecord>> {
        Ok(ProjectRuleProjection::get(&self.engine.projection_state(), channel_id, id)?.filter(|rule| rule.state != RuleState::Deleted))
    }

    pub fn project_rules_on(&self) -> wabidb::error::Result<Vec<ProjectRuleRecord>> {
        ProjectRuleProjection::all_on(&self.engine.projection_state())
    }

    /// `on` is for a person; the caller checks that. The same id with the same words
    /// gives the stored record back.
    pub async fn create_project_rule(&self, channel_id: &str, rule_id: &str, fields: RuleFields, on: bool, actor: u64, actor_is_ai: bool) -> Result<ProjectRuleRecord, RuleWriteError> {
        let _guard = self.project_task_write.lock().await;
        if let Some(old) = ProjectRuleProjection::get(&self.engine.projection_state(), channel_id, rule_id)? {
            let same = old.made_by_user_id == actor && old.name == fields.name && old.trigger == fields.trigger && old.card == fields.card;
            return if same { Ok(old) } else { Err(RuleWriteError::Changed("This operationId was used for another automation")) };
        }
        if self.list_project_rules(channel_id)?.len() >= MOST_RULES {
            return Err(RuleWriteError::Invalid("This project has 50 automations already; delete one first"));
        }
        let now = now_micros();
        let rule = ProjectRuleRecord {
            rule_id: rule_id.to_owned(),
            channel_id: channel_id.to_owned(),
            name: fields.name,
            state: if on { RuleState::On } else { RuleState::Suggested },
            trigger: fields.trigger,
            card: fields.card,
            made_by_user_id: actor,
            made_by_ai: actor_is_ai,
            turned_on_by_user_id: on.then_some(actor),
            since_micros: now,
            runs: vec![],
            created_at_micros: now,
            updated_at_micros: now,
            revision: 1,
        };
        self.save_rule("create_project_rule", actor, SavedRule { rule, card: None }).await
    }

    /// A person changes what it does, or turns it on, off or away. Whoever turns it on
    /// or changes it while it is on answers for it from then on.
    pub async fn change_project_rule(&self, channel_id: &str, rule_id: &str, expected_revision: u64, fields: Option<RuleFields>, state: RuleState, actor: u64) -> Result<ProjectRuleRecord, RuleWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut rule = self.get_project_rule(channel_id, rule_id)?.ok_or(RuleWriteError::NotFound)?;
        if rule.revision != expected_revision {
            return Err(RuleWriteError::Changed(CHANGED));
        }
        let now = now_micros();
        if let Some(fields) = fields {
            rule.name = fields.name;
            rule.trigger = fields.trigger;
            rule.card = fields.card;
        }
        rule.state = state;
        if state == RuleState::On {
            rule.turned_on_by_user_id = Some(actor);
            // Nothing from while it was off, or before it said this.
            rule.since_micros = now;
        }
        rule.updated_at_micros = now;
        rule.revision += 1;
        self.save_rule("change_project_rule", actor, SavedRule { rule, card: None }).await
    }

    /// Make the card for one cause, once. `None` when this cause was dealt with or the
    /// rule changed since it was looked at.
    pub async fn run_project_rule(&self, seen: &ProjectRuleRecord, cause: Cause, may_write: bool, assignee: Option<u64>) -> Result<Option<ProjectRuleRecord>, RuleWriteError> {
        let _guard = self.project_task_write.lock().await;
        let Some(mut rule) = self.get_project_rule(&seen.channel_id, &seen.rule_id)?.filter(|rule| rule.state == RuleState::On && rule.revision == seen.revision) else {
            return Ok(None);
        };
        if rule.runs.iter().any(|run| run.cause == cause.id) {
            return Ok(None);
        }
        let now = now_micros();
        let most = if matches!(rule.trigger, RuleTrigger::Form { .. }) { MOST_FORMS_A_DAY } else { MOST_A_DAY };
        let today = rule.runs.iter().filter(|run| run.outcome == RuleOutcome::Made && now - run.at_micros < DAY_MICROS).count();
        let actor = cause.by_user_id.or(rule.turned_on_by_user_id).unwrap_or(rule.made_by_user_id);
        let mut run = RuleRun { cause: cause.id.clone(), at_micros: now, outcome: RuleOutcome::Made, task_id: None, title: cause.title.chars().take(200).collect(), by_user_id: cause.by_user_id };
        let mut card = None;
        if !may_write {
            run.outcome = RuleOutcome::NoRight;
            rule.state = RuleState::Off;
            rule.revision += 1;
        } else if today >= most {
            run.outcome = RuleOutcome::TooMany;
            // The rest of what waits is let go, or it would be looked at again and again.
            rule.since_micros = now;
        } else {
            let made = made_card(&rule, &cause, actor, assignee, now);
            run.task_id = Some(made.task_id.clone());
            card = Some(made);
        }
        rule.runs.insert(0, run);
        // A cause is looked for up to a day back, so the runs of the last day all stay.
        let mut others = 0;
        rule.runs.retain(|run| {
            others += 1;
            others <= KEPT_RUNS || (run.outcome == RuleOutcome::Made && now - run.at_micros < 2 * DAY_MICROS)
        });
        self.save_rule("run_project_rule", actor, SavedRule { rule, card }).await.map(Some)
    }

    /// Whether the card an earlier cause made still says what this one would. Once somebody has
    /// changed or removed it, nobody can tell any more, and then it does.
    pub fn rule_made_the_same(&self, rule: &ProjectRuleRecord, task_id: Option<&str>, cause: &Cause) -> wabidb::error::Result<bool> {
        let Some(card) = task_id.map(|id| self.get_project_task(&rule.channel_id, id)).transpose()?.flatten().filter(|card| card.revision == 1) else {
            return Ok(true);
        };
        Ok((card.description, card.notes) == description_and_notes(card_text(rule, cause)))
    }

    async fn save_rule(&self, command: &str, actor: u64, saved: SavedRule) -> Result<ProjectRuleRecord, RuleWriteError> {
        self.run(actor, command, saved.rule.channel_id.clone(), EVENT, encode_event(&saved), true).await?;
        Ok(saved.rule)
    }
}

/// A long text goes on in the card's notes, if it can from a new paragraph on.
fn description_and_notes(text: String) -> (String, String) {
    let Some((end, _)) = text.char_indices().nth(CARD_TEXT) else { return (text, String::new()) };
    let fits = |at: &usize| text[*at..].trim_start().chars().count() <= CARD_TEXT;
    let cut = text[..end].rfind("\n\n").filter(fits).unwrap_or(end);
    (text[..cut].to_owned(), text[cut..].trim_start().chars().take(CARD_TEXT).collect())
}

/// The text of the card a cause makes, before it is divided.
pub fn card_text(rule: &ProjectRuleRecord, cause: &Cause) -> String {
    let own = rule.card.description.replace("{title}", &cause.title);
    [own, cause.details.clone()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")
}

fn made_card(rule: &ProjectRuleRecord, cause: &Cause, actor: u64, assignee: Option<u64>, now: i64) -> ProjectTaskRecord {
    let fill = |text: &str| text.replace("{title}", &cause.title);
    let title: String = fill(&rule.card.title).chars().take(200).collect();
    let (description, notes) = description_and_notes(card_text(rule, cause));
    ProjectTaskRecord {
        task_id: format!("{MADE_BY_RULE}{}", uuid::Uuid::new_v4().simple()),
        channel_id: rule.channel_id.clone(),
        title: if title.trim().is_empty() { rule.name.clone() } else { title },
        description,
        status: "todo".into(),
        priority: rule.card.priority.clone(),
        due_date_millis: rule.card.due_in_days.map(|days| now / 1000 + i64::from(days) * 24 * 60 * 60 * 1000),
        assignee_user_id: assignee,
        created_by_user_id: actor,
        updated_by_user_id: actor,
        created_at_micros: now,
        updated_at_micros: now,
        revision: 1,
        is_archived: false,
        notes,
        checklist: vec![],
        related_task_ids: vec![],
        human_estimate_minutes: None,
        blocked_reason: None,
        decision: None,
        waits_on_task_ids: vec![],
    }
}
