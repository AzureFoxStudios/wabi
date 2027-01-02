//! What a forum has beside its posts: its labels, the awards people gave, and
//! how each writer stands.
//!
//! Labels and awards are in `forum_extras.json`. A score is never stored: it is
//! counted from the posts, so it follows a vote that is switched, a solution that
//! moves and a post that is removed.
//!
//! - A score is one point for every person who voted a post up and
//!   [`SOLUTION_POINTS`] for every answer that was chosen as a thread's solution.
//!   A vote down takes nothing away, and votes of AIs do not count.
//! - Whoever solves a thread of somebody else earns one award, to give away. No
//!   award can be bought, and nobody starts with one.
//! - A person and their own AIs are one here, so that nobody lifts themselves up.
//! - Private chats are left out of all of it.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use wabidb::{engine::wabi_store::WabiStore, projections::forum::{ForumProjection, StandingPost}};

use crate::{error::AppError, sidecar_store::{SidecarError, SidecarStore}, state::AppState};

pub const FILE: &str = "forum_extras.json";
pub const SOLUTION_POINTS: u64 = 5;
pub const MAX_LABELS: usize = 30;
pub const MAX_LABEL_CHARS: usize = 40;
pub const MAX_ABOUT_CHARS: usize = 160;
pub const MAX_WHY_CHARS: usize = 200;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub name: String,
    #[serde(default)]
    pub about: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Award {
    pub id: String,
    pub channel_id: String,
    pub thread_id: String,
    pub post_id: String,
    // `named_accounts` finds the two people by the ends of these names.
    pub given_by: u64,
    pub to_user: u64,
    pub why: String,
    pub at_micros: i64,
    /// Taken off by staff. It stays spent for the person who gave it.
    #[serde(default)]
    pub removed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Extras {
    /// Per forum, in the order staff put them.
    labels: BTreeMap<String, Vec<Label>>,
    awards: Vec<Award>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Standing {
    pub useful: u64,
    pub solved: u64,
    pub awards: u64,
}

impl Standing {
    pub fn score(self) -> u64 {
        self.useful + SOLUTION_POINTS * self.solved
    }
}

/// Everything that counts now.
pub struct Overview {
    /// Every post outside private chats, by its id.
    pub posts: HashMap<String, StandingPost>,
    pub people: HashMap<u64, Standing>,
    pub awards: Vec<Award>,
    pub unreadable: bool,
    spent: HashMap<u64, u64>,
}

impl Overview {
    /// How many awards this person has left to give.
    pub fn to_give(&self, account: u64) -> u64 {
        if self.unreadable {
            return 0;
        }
        let earned = self.people.get(&account).map_or(0, |standing| standing.solved);
        earned.saturating_sub(self.spent.get(&account).copied().unwrap_or(0))
    }
}

/// `person` says who stands behind an account, `None` when that is not known.
/// `is_ai` says whether an account is an AI.
fn count(posts: Vec<StandingPost>, votes: Vec<(Vec<u8>, u64)>, person: &HashMap<u64, Option<u64>>, is_ai: &HashSet<u64>) -> (HashMap<String, StandingPost>, HashMap<u64, Standing>) {
    let others = |a: u64, b: u64| matches!((person.get(&a), person.get(&b)), (Some(Some(a)), Some(Some(b))) if a != b);
    let mut people: HashMap<u64, Standing> = HashMap::new();
    let asked: HashMap<(&str, &str), u64> = posts.iter()
        .filter(|post| post.is_thread_starter)
        .map(|post| ((post.channel_id.as_str(), post.thread_id.as_str()), post.author_user_id))
        .collect();
    for post in posts.iter().filter(|post| post.is_solution) {
        let asker = asked.get(&(post.channel_id.as_str(), post.thread_id.as_str()));
        if asker.is_some_and(|asker| others(*asker, post.author_user_id)) {
            people.entry(post.author_user_id).or_default().solved += 1;
        }
    }
    let written: HashMap<&[u8], u64> = posts.iter().map(|post| (post.key.as_slice(), post.author_user_id)).collect();
    for (post, voter) in &votes {
        if let Some(author) = written.get(post.as_slice()) {
            if !is_ai.contains(voter) && others(*voter, *author) {
                people.entry(*author).or_default().useful += 1;
            }
        }
    }
    (posts.into_iter().map(|post| (post.post_id.clone(), post)).collect(), people)
}

pub async fn overview(state: &AppState) -> Result<Overview, AppError> {
    let (mut posts, votes) = {
        let projections = state.wdb.engine().projection_state();
        (ForumProjection::standing_posts(&projections)?, ForumProjection::up_votes(&projections)?)
    };
    let mut shared = HashSet::new();
    for channel_id in posts.iter().map(|post| post.channel_id.clone()).collect::<HashSet<_>>() {
        if state.wdb.get_channel(&channel_id).await?.is_some_and(|channel| !crate::channel_access::is_conversation(channel.channel_kind)) {
            shared.insert(channel_id);
        }
    }
    posts.retain(|post| shared.contains(&post.channel_id));

    let owner = (*state.owner_user_id.read().await).unwrap_or_default() as u64;
    let (mut person, mut is_ai) = (HashMap::new(), HashSet::new());
    for account in posts.iter().map(|post| post.author_user_id).chain(votes.iter().map(|(_, voter)| *voter)).collect::<HashSet<_>>() {
        let behind = if state.bot_registry.is_bot(account).await {
            is_ai.insert(account);
            crate::forum_votes::person_behind(state, account, owner)
        } else {
            Some(account)
        };
        person.insert(account, behind);
    }
    let (posts, mut people) = count(posts, votes, &person, &is_ai);

    let saved = state.forum_extras.get();
    let unreadable = saved.is_err();
    let (mut spent, mut awards) = (HashMap::new(), Vec::new());
    for award in saved.iter().flat_map(|saved| &saved.awards) {
        *spent.entry(award.given_by).or_default() += 1;
        if !award.removed && posts.contains_key(&award.post_id) {
            people.entry(award.to_user).or_default().awards += 1;
            awards.push(award.clone());
        }
    }
    Ok(Overview { posts, people, awards, unreadable, spent })
}

/// The labels staff set for a forum; none while the file cannot be read.
pub fn labels(state: &AppState, channel_id: &str) -> Vec<Label> {
    state.forum_extras.get().ok().and_then(|saved| saved.labels.get(channel_id).cloned()).unwrap_or_default()
}

fn not_saved(error: SidecarError) -> AppError {
    tracing::error!(%error, "forum labels and awards could not be saved");
    AppError::ServiceUnavailable("Labels and awards cannot be saved on this server right now".into())
}

/// Trimmed, without empty ones and without a name twice.
pub fn checked_labels(labels: Vec<Label>) -> Result<Vec<Label>, AppError> {
    let mut names = HashSet::new();
    let mut checked = Vec::new();
    for label in labels {
        let label = Label { name: label.name.split_whitespace().collect::<Vec<_>>().join(" "), about: label.about.trim().to_owned() };
        if label.name.is_empty() {
            continue;
        }
        if label.name.chars().count() > MAX_LABEL_CHARS {
            return Err(AppError::BadRequest(format!("A label can have at most {MAX_LABEL_CHARS} characters")));
        }
        if label.about.chars().count() > MAX_ABOUT_CHARS {
            return Err(AppError::BadRequest(format!("What a label is for can have at most {MAX_ABOUT_CHARS} characters")));
        }
        if !names.insert(label.name.to_lowercase()) {
            return Err(AppError::BadRequest(format!("The label {} is there twice", label.name)));
        }
        checked.push(label);
    }
    if checked.len() > MAX_LABELS {
        return Err(AppError::BadRequest(format!("A forum can have at most {MAX_LABELS} labels")));
    }
    Ok(checked)
}

/// What is still here of rooms that were deleted, because the file could not be read at
/// that moment. False when it still cannot be read or saved.
pub(crate) fn forget_deleted_rooms(state: &AppState) -> bool {
    let Ok(saved) = state.forum_extras.get() else { return false };
    let stored = state.wdb.engine().projection_state();
    let named: HashSet<&String> = saved.labels.keys().chain(saved.awards.iter().map(|award| &award.channel_id)).collect();
    named.into_iter().all(|room| match wabidb::projections::deleted_rooms::get(stored, room) {
        Ok(Some(_)) => forget_room(state, room).is_ok(),
        Ok(None) => true,
        Err(_) => false,
    })
}

/// The room was deleted: its labels go, and the awards for what was written there.
/// Whoever gave one has it back.
pub(crate) fn forget_room(state: &AppState, channel_id: &str) -> Result<(), AppError> {
    let forgotten = state.forum_extras.update(|saved| {
        saved.labels.remove(channel_id);
        saved.awards.retain(|award| award.channel_id != channel_id);
    });
    match forgotten {
        // Nobody can read them any more either. After a repair: `forget_deleted_rooms`.
        Err(SidecarError::Unreadable(_)) => Ok(()),
        done => done.map_err(not_saved),
    }
}

pub fn set_labels(state: &AppState, channel_id: &str, labels: Vec<Label>) -> Result<(), AppError> {
    state.forum_extras.update(|saved| {
        if labels.is_empty() {
            saved.labels.remove(channel_id);
        } else {
            saved.labels.insert(channel_id.to_owned(), labels);
        }
    }).map_err(not_saved)
}

/// `earned` is what the giver earned so far. The rest is checked while the file
/// is held, so two requests at once cannot spend one award twice.
pub fn give(store: &SidecarStore<Extras>, award: Award, earned: u64) -> Result<(), AppError> {
    store.update(|saved| {
        let mine = || saved.awards.iter().filter(|given| given.given_by == award.given_by);
        if mine().any(|given| given.post_id == award.post_id) {
            return Err(AppError::Conflict("You gave this post an award already".into()));
        }
        if mine().count() as u64 >= earned {
            return Err(AppError::Conflict("You have no award to give. You earn one when your answer solves somebody else's thread".into()));
        }
        saved.awards.push(award);
        Ok(())
    }).map_err(not_saved)?
}

pub fn find(state: &AppState, id: &str) -> Option<Award> {
    state.forum_extras.get().ok()?.awards.iter().find(|award| award.id == id && !award.removed).cloned()
}

pub fn take_off(state: &AppState, id: &str) -> Result<(), AppError> {
    state.forum_extras.update(|saved| {
        if let Some(award) = saved.awards.iter_mut().find(|award| award.id == id) {
            award.removed = true;
            award.why.clear();
        }
    }).map_err(not_saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn post(id: &str, thread: &str, author: u64, is_solution: bool) -> StandingPost {
        StandingPost { key: id.into(), post_id: id.into(), thread_id: thread.into(), channel_id: "ch".into(), author_user_id: author,
            created_at_micros: 1, is_solution, is_thread_starter: id == thread }
    }

    #[test]
    fn nobody_lifts_themselves_and_ais_have_no_say() {
        // 1 and 2 are people, 11 is the AI of 1, 12 that of 2, 13 is nobody's we know.
        let person = HashMap::from([(1, Some(1)), (2, Some(2)), (11, Some(1)), (12, Some(2)), (13, None)]);
        let is_ai = HashSet::from([11, 12, 13]);
        let posts = vec![
            post("a", "a", 1, false), post("a2", "a", 2, true),
            post("b", "b", 11, false), post("b1", "b", 1, true),
            post("c", "c", 2, false), post("c11", "c", 11, true),
            post("d", "d", 13, false), post("d1", "d", 1, true),
        ];
        let votes = [("a2", 1), ("a2", 2), ("a2", 11), ("a2", 12), ("c11", 1), ("c11", 2), ("gone", 1)]
            .map(|(post, voter)| (post.as_bytes().to_vec(), voter)).to_vec();
        let (_, people) = count(posts, votes, &person, &is_ai);
        assert_eq!(people.get(&2), Some(&Standing { useful: 1, solved: 1, awards: 0 }));
        assert_eq!(people[&2].score(), 6);
        assert_eq!(people.get(&1), None, "their own AI asked, or nobody knows whose AI did");
        assert_eq!(people.get(&11), Some(&Standing { useful: 1, solved: 1, awards: 0 }));
    }

    #[test]
    fn an_award_is_spent_once_and_a_post_gets_one_from_each() {
        let dir = tempfile::tempdir().unwrap();
        let store = SidecarStore::<Extras>::open(dir.path().to_str().unwrap(), FILE);
        let award = |post: &str| Award { id: post.into(), channel_id: "ch".into(), thread_id: "t".into(), post_id: post.into(), given_by: 1, to_user: 2,
            why: "Good".into(), at_micros: 1, removed: false };
        assert!(matches!(give(&store, award("a"), 0), Err(AppError::Conflict(_))));
        give(&store, award("a"), 2).unwrap();
        assert!(matches!(give(&store, award("a"), 2), Err(AppError::Conflict(_))));
        give(&store, award("b"), 2).unwrap();
        assert!(matches!(give(&store, award("c"), 2), Err(AppError::Conflict(_))));
        let again = SidecarStore::<Extras>::open(dir.path().to_str().unwrap(), FILE);
        assert_eq!(again.get().unwrap().awards.len(), 2, "they are there after a restart");
    }

    #[test]
    fn labels_are_tidied_and_bounded() {
        let label = |name: &str, about: &str| Label { name: name.into(), about: about.into() };
        assert_eq!(checked_labels(vec![label("  Show   and tell ", " Done things "), label("  ", "x")]).unwrap(), [label("Show and tell", "Done things")]);
        assert!(checked_labels(vec![label("Bug", ""), label("bug", "")]).is_err());
        assert!(checked_labels(vec![label(&"a".repeat(MAX_LABEL_CHARS + 1), "")]).is_err());
        assert!(checked_labels(vec![label("a", &"b".repeat(MAX_ABOUT_CHARS + 1))]).is_err());
        assert!(checked_labels((0..=MAX_LABELS).map(|n| label(&n.to_string(), "")).collect()).is_err());
    }
}
