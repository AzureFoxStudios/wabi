//! What a forum score says to the person who reads it.
//!
//! The database keeps one vote per account (`wabidb::projections::forum`). Two
//! rules of this server come on top when a post is shown, because they depend
//! on things that can change later: whose AI an account is, and whether the room
//! is a human space.
//!
//! - All AIs of one member together have one vote on a post, next to the member's
//!   own. It is the vote that one of them gave or switched last; giving the
//!   same one again changes nothing. The AIs of the owner, which are
//!   the ones no member keeps, share one in the same way.
//! - In a human space no vote of an AI counts, also not one from before.

use std::collections::HashMap;

use serde_json::{json, Value};
use wabidb::domain::ForumPost;
use wabidb::projections::forum::{ForumProjection, ForumVoteRecord};

use crate::auth_extractor::AuthUser;
use crate::error::AppError;
use crate::state::AppState;

/// Who stands behind an AI account.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Keeper {
    Person(u64),
    /// `bot_requests.json` cannot be read. Such AIs share one vote until it can.
    Unknown,
}

struct AiVote {
    keeper: Keeper,
    up: bool,
    commit_seq: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Score {
    up: u64,
    down: u64,
    /// The part of `up` and `down` that came from AIs.
    ai_up: u64,
    ai_down: u64,
    ai_left_out: bool,
    /// The part of `up` and `down` whose voters nobody recorded.
    unknown_up: u64,
    unknown_down: u64,
}

/// `stored` is the score in the database, `people` how many recorded votes of
/// people it holds, both as (up, down).
fn score(stored: (u64, u64), people: (u64, u64), ais: &[AiVote], human_space: bool) -> Score {
    let recorded = ais.iter().fold(people, |(up, down), vote| if vote.up { (up + 1, down) } else { (up, down + 1) });
    let unknown = (stored.0.saturating_sub(recorded.0), stored.1.saturating_sub(recorded.1));
    let mut last: HashMap<Keeper, &AiVote> = HashMap::new();
    if !human_space {
        for vote in ais {
            let kept = last.entry(vote.keeper).or_insert(vote);
            if vote.commit_seq > kept.commit_seq {
                *kept = vote;
            }
        }
    }
    let ai_up = last.values().filter(|vote| vote.up).count() as u64;
    let ai_down = last.len() as u64 - ai_up;
    Score {
        up: people.0 + unknown.0 + ai_up,
        down: people.1 + unknown.1 + ai_down,
        ai_up,
        ai_down,
        ai_left_out: human_space && !ais.is_empty(),
        unknown_up: unknown.0,
        unknown_down: unknown.1,
    }
}

fn keeper_of(state: &AppState, bot: u64, owner: u64) -> Keeper {
    match state.member_ais.of(bot) {
        Ok(Some(ai)) => Keeper::Person(ai.keeper),
        Ok(None) => Keeper::Person(owner),
        Err(crate::member_ai::Unknown) => Keeper::Unknown,
    }
}

/// The account of the person behind an AI; `None` while nobody can tell.
pub(crate) fn person_behind(state: &AppState, bot: u64, owner: u64) -> Option<u64> {
    match keeper_of(state, bot, owner) {
        Keeper::Person(person) => Some(person),
        Keeper::Unknown => None,
    }
}

fn votes_on(state: &AppState, post: &ForumPost) -> Result<Vec<ForumVoteRecord>, AppError> {
    let projections = state.wdb.engine().projection_state();
    Ok(ForumProjection::votes_on(&projections, &post.channel_id, &post.thread_id, &post.post_id)?)
}

/// The caller's own vote on a post, `up` or `down`.
pub fn vote_of(state: &AppState, post: &ForumPost, account: u64) -> Result<Option<String>, AppError> {
    Ok(votes_on(state, post)?.into_iter().find(|vote| vote.voter_user_id == account).map(|vote| vote.direction))
}

/// Posts of one room as every forum route answers them.
pub async fn views(state: &AppState, auth: &AuthUser, channel_id: &str, posts: Vec<ForumPost>) -> Result<Vec<Value>, AppError> {
    let human_space = crate::ai_spaces::is_human_space_id(state, channel_id).await;
    let owner = (*state.owner_user_id.read().await).unwrap_or_default() as u64;
    let mut views = Vec::with_capacity(posts.len());
    for post in posts {
        let (mut people, mut ais, mut mine) = ((0, 0), Vec::new(), None);
        for vote in votes_on(state, &post)? {
            let up = vote.direction == "up";
            if state.bot_registry.is_bot(vote.voter_user_id).await {
                ais.push(AiVote { keeper: keeper_of(state, vote.voter_user_id, owner), up, commit_seq: vote.commit_seq });
            } else if up {
                people.0 += 1;
            } else {
                people.1 += 1;
            }
            if vote.voter_user_id == auth.user_id as u64 {
                mine = Some(vote.direction);
            }
        }
        let score = score((post.votes_up, post.votes_down), people, &ais, human_space);
        let mut view = serde_json::to_value(&post).map_err(|error| AppError::Internal(error.to_string()))?;
        for (key, value) in [
            ("votes_up", json!(score.up)),
            ("votes_down", json!(score.down)),
            ("ai_votes_up", json!(score.ai_up)),
            ("ai_votes_down", json!(score.ai_down)),
            ("ai_votes_left_out", json!(score.ai_left_out)),
            ("unattributed_up", json!(score.unknown_up)),
            ("unattributed_down", json!(score.unknown_down)),
            ("my_vote", json!(mine)),
        ] {
            view[key] = value;
        }
        views.push(view);
    }
    Ok(views)
}

/// [`views`] for one post.
pub async fn view(state: &AppState, auth: &AuthUser, post: ForumPost) -> Result<Value, AppError> {
    let channel_id = post.channel_id.clone();
    Ok(views(state, auth, &channel_id, vec![post]).await?.remove(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ai(keeper: u64, up: bool, commit_seq: u64) -> AiVote {
        AiVote { keeper: Keeper::Person(keeper), up, commit_seq }
    }

    #[test]
    fn the_ais_of_one_member_share_the_vote_given_last() {
        // Two people up; three AIs of member 1 (last one down), one of member 2.
        let ais = [ai(1, true, 5), ai(1, false, 9), ai(1, true, 7), ai(2, true, 6)];
        let seen = score((5, 1), (2, 0), &ais, false);
        assert_eq!(seen, Score { up: 3, down: 1, ai_up: 1, ai_down: 1, ..Default::default() });
    }

    #[test]
    fn a_human_space_leaves_every_ai_vote_out() {
        let seen = score((2, 1), (1, 0), &[ai(1, true, 5), ai(2, false, 6)], true);
        assert_eq!(seen, Score { up: 1, down: 0, ai_left_out: true, ..Default::default() });
        assert!(!score((1, 0), (1, 0), &[], true).ai_left_out, "nothing was left out");
    }

    #[test]
    fn votes_without_a_recorded_voter_stay_and_are_named() {
        let seen = score((7, 2), (1, 2), &[ai(1, true, 5)], false);
        assert_eq!(seen, Score { up: 7, down: 2, ai_up: 1, unknown_up: 5, ..Default::default() });
    }
}
