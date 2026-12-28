use crate::engine::locks::ProjectionState;
use crate::format::versioned::{self, RecordFormat};
use crate::error::Result;
use crate::projections::codec::RecordCodec;
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::query::{apply_limit, ForumFilter, QueryableProjection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ForumPostRecord {
    pub post_id: String,
    pub thread_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub body: String,
    pub created_at_micros: i64,
    pub edited_at_micros: Option<i64>,
    pub is_deleted: bool,
    pub is_thread_starter: bool,
    pub title: String,
    pub tags: Vec<String>,
    pub votes_up: u64,
    pub votes_down: u64,
    pub is_solution: bool,
    pub category: Option<String>,
}

/// Payload of `forum_post_voted`. The one definition of this durable layout:
/// the adapter encodes it with [`encode_vote`], the projection and local write
/// admission decode it with [`decode_vote`]. Never change its fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VotePayload {
    pub post_id: String,
    pub thread_id: String,
    pub channel_id: String,
    pub direction: String,
    pub actor_user_id: u64,
}

/// Payload of `forum_post_solution_set`. The one definition of this durable
/// layout: the adapter encodes it with [`encode_solution`], the projection and
/// local write admission decode it with [`decode_solution`]. Never change its
/// fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SolutionPayload {
    pub post_id: String,
    pub thread_id: String,
    pub channel_id: String,
    pub actor_user_id: u64,
}

/// Versioned durable layout of [`VotePayload`]; see `format::versioned`. The
/// first field is a `String`, so legacy bytes never start with the marker.
const VOTE_FORMAT: RecordFormat = RecordFormat::new(*b"FVOT", "forum vote payload");

pub fn encode_vote(v: &VotePayload) -> Vec<u8> {
    versioned::encode_v1(&VOTE_FORMAT, v)
}

pub(crate) fn decode_vote(buf: &[u8]) -> Result<VotePayload> {
    versioned::decode_v1(&VOTE_FORMAT, buf)
}

/// Versioned durable layout of [`SolutionPayload`]; see `format::versioned`.
/// The first field is a `String`, so legacy bytes never start with the marker.
const SOLUTION_FORMAT: RecordFormat = RecordFormat::new(*b"FSOL", "forum solution payload");

pub fn encode_solution(s: &SolutionPayload) -> Vec<u8> {
    versioned::encode_v1(&SOLUTION_FORMAT, s)
}

pub(crate) fn decode_solution(buf: &[u8]) -> Result<SolutionPayload> {
    versioned::decode_v1(&SOLUTION_FORMAT, buf)
}

impl RecordCodec for ForumPostRecord {
    fn codec_name() -> &'static str {
        "forum_posts"
    }

    fn encode(&self) -> Vec<u8> {
        encode_record(self)
    }

    fn decode(buf: &[u8]) -> Result<Self> {
        decode_record(buf)
    }
}

/// Versioned durable layout of [`ForumPostRecord`]; see `format::versioned`.
const FORMAT: RecordFormat = RecordFormat::new(*b"FPST", "forum projection");

pub fn encode_record(r: &ForumPostRecord) -> Vec<u8> {
    versioned::encode_v1(&FORMAT, r)
}

pub fn decode_record(buf: &[u8]) -> Result<ForumPostRecord> {
    versioned::decode_v1(&FORMAT, buf)
}

/// One account's vote on one post, a row of the index `forum_votes`. Its key is
/// the post's key ([`encode_key`]) followed by the voter as 8 big-endian bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForumVoteRecord {
    pub voter_user_id: u64,
    /// `up` or `down`.
    pub direction: String,
    /// The commit that set this direction.
    pub commit_seq: u64,
}

/// Versioned durable layout of [`ForumVoteRecord`]; see `format::versioned`.
/// Never written without a version, so there are no legacy bytes.
const VOTER_FORMAT: RecordFormat = RecordFormat::new(*b"FVTR", "forum voter row");

pub fn encode_voter(r: &ForumVoteRecord) -> Vec<u8> {
    versioned::encode_v1(&VOTER_FORMAT, r)
}

pub fn decode_voter(buf: &[u8]) -> Result<ForumVoteRecord> {
    versioned::decode_v1(&VOTER_FORMAT, buf)
}

fn voter_key(post_key: &[u8], voter_user_id: u64) -> Vec<u8> {
    [post_key, &voter_user_id.to_be_bytes()].concat()
}

pub fn encode_key(channel_id: &str, thread_id: &str, post_id: &str) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(channel_id.as_bytes());
    buf.extend_from_slice(&(thread_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(thread_id.as_bytes());
    buf.extend_from_slice(&(post_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(post_id.as_bytes());
    buf
}

impl ForumProjection {
    /// Look up a single forum post.
    pub fn get_post(state: &ProjectionState, channel_id: &str, thread_id: &str, post_id: &str) -> Result<Option<ForumPostRecord>> {
        let key = encode_key(channel_id, thread_id, post_id);
        match state.get("forum_posts", &key) {
            None => Ok(None),
            Some(bytes) => decode_record(&bytes).map(Some),
        }
    }

    /// List all posts in a thread. When `include_deleted` is false (the
    /// common case), soft-deleted records are filtered out.
    pub fn list_posts(state: &ProjectionState, channel_id: &str, thread_id: &str, include_deleted: bool) -> Result<Vec<ForumPostRecord>> {
        let mut prefix = Vec::new();
        prefix.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(channel_id.as_bytes());
        prefix.extend_from_slice(&(thread_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(thread_id.as_bytes());
        let mut results = Vec::new();
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                if include_deleted || !record.is_deleted {
                    results.push(record);
                }
            }
        });
        Ok(results)
    }

    /// List all threads (starter posts) in a channel. When `include_deleted`
    /// is false (the common case), soft-deleted records are filtered out.
    pub fn list_threads(state: &ProjectionState, channel_id: &str, include_deleted: bool) -> Result<Vec<ForumPostRecord>> {
        let mut prefix = Vec::new();
        prefix.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(channel_id.as_bytes());
        let mut results = Vec::new();
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                if record.is_thread_starter && (include_deleted || !record.is_deleted) {
                    results.push(record);
                }
            }
        });
        Ok(results)
    }

    /// What a list of threads says about the answers to each one, by thread id.
    /// Read from the posts, never saved. Threads without a reply are left out.
    /// `shown` says of a post's time whether this reader may see it: a reply
    /// that is hidden from them must not show up as a number either.
    pub fn replies_by_thread(
        state: &ProjectionState,
        channel_id: &str,
        shown: impl Fn(i64) -> bool,
    ) -> HashMap<String, ThreadReplies> {
        let mut prefix = (channel_id.len() as u64).to_le_bytes().to_vec();
        prefix.extend_from_slice(channel_id.as_bytes());
        let mut threads: HashMap<String, ThreadReplies> = HashMap::new();
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            let Ok(post) = decode_record(value) else { return };
            if post.is_deleted || post.is_thread_starter || !shown(post.created_at_micros) {
                return;
            }
            let replies = threads.entry(post.thread_id).or_default();
            replies.count += 1;
            replies.has_solution |= post.is_solution;
            if replies.count == 1 || post.created_at_micros >= replies.last_at_micros {
                replies.last_at_micros = post.created_at_micros;
                replies.last_user_id = post.author_user_id;
            }
        });
        threads
    }

    /// Every post of a channel, also removed ones: who wrote it, when, and whether it began a thread.
    pub fn authors(state: &ProjectionState, channel_id: &str) -> Vec<(u64, i64, bool)> {
        let mut prefix = (channel_id.len() as u64).to_le_bytes().to_vec();
        prefix.extend_from_slice(channel_id.as_bytes());
        let mut authors = Vec::new();
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                authors.push((record.author_user_id, record.created_at_micros, record.is_thread_starter));
            }
        });
        authors
    }

    /// Every post that can still be read, in all channels: a removed post is left
    /// out, and so is every answer in a removed thread.
    pub fn standing_posts(state: &ProjectionState) -> Vec<StandingPost> {
        let mut posts = Vec::new();
        state.for_each("forum_posts", |key, value| {
            if let Ok(record) = decode_record(value) {
                if !record.is_deleted {
                    posts.push(StandingPost {
                        key: key.to_vec(),
                        post_id: record.post_id,
                        thread_id: record.thread_id,
                        channel_id: record.channel_id,
                        author_user_id: record.author_user_id,
                        created_at_micros: record.created_at_micros,
                        is_solution: record.is_solution && !record.is_thread_starter,
                        is_thread_starter: record.is_thread_starter,
                    });
                }
            }
        });
        let threads: std::collections::HashSet<(String, String)> = posts.iter()
            .filter(|post| post.is_thread_starter)
            .map(|post| (post.channel_id.clone(), post.thread_id.clone()))
            .collect();
        posts.retain(|post| threads.contains(&(post.channel_id.clone(), post.thread_id.clone())));
        posts
    }

    /// Who voted a post up, for every post: the post's key and the voter.
    pub fn up_votes(state: &ProjectionState) -> Vec<(Vec<u8>, u64)> {
        let mut votes = Vec::new();
        state.for_each("forum_votes", |key, value| {
            if let (Ok(vote), Some(post)) = (decode_voter(value), key.len().checked_sub(8)) {
                if vote.direction == "up" {
                    votes.push((key[..post].to_vec(), vote.voter_user_id));
                }
            }
        });
        votes
    }

    /// When the newest thread or post still in a channel was written.
    pub fn newest_created_at(state: &ProjectionState, channel_id: &str) -> Option<i64> {
        let mut prefix = (channel_id.len() as u64).to_le_bytes().to_vec();
        prefix.extend_from_slice(channel_id.as_bytes());
        let mut newest = None;
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                if !record.is_deleted {
                    newest = newest.max(Some(record.created_at_micros));
                }
            }
        });
        newest
    }

    /// Visits every post and answer still in a channel, in one pass.
    pub fn each_live(state: &ProjectionState, channel_id: &str, mut visit: impl FnMut(ForumPostRecord)) {
        let mut prefix = (channel_id.len() as u64).to_le_bytes().to_vec();
        prefix.extend_from_slice(channel_id.as_bytes());
        state.prefix_scan("forum_posts", &prefix, |_key, value| {
            if let Ok(record) = decode_record(value) {
                if !record.is_deleted {
                    visit(record);
                }
            }
        });
    }

    /// Whether there is any post whose votes could be counted another way. A
    /// saved score of 0 says nothing: an older build let an edit that was
    /// written beside a vote put the score back.
    pub(crate) fn holds_posts(state: &ProjectionState) -> bool {
        state.index_len("forum_posts") > 0
    }

    /// Whether posts rebuilt from the log are the saved ones, but for their
    /// scores. A saved post with votes that has none in the log means that votes
    /// are missing from the log, so that counts as a difference too. The other
    /// way round the log knows more, see [`Self::holds_posts`].
    pub(crate) fn only_votes_differ(
        saved: &ProjectionState,
        rebuilt: &ProjectionState,
    ) -> std::result::Result<(), String> {
        let mut problem = None;
        let mut found = 0;
        saved.for_each("forum_posts", |key, value| {
            if problem.is_some() {
                return;
            }
            let ours = decode_record(value);
            let theirs = rebuilt.get("forum_posts", key).map(|value| decode_record(&value));
            let (Ok(ours), Some(Ok(theirs))) = (ours, theirs) else {
                problem = Some("a saved post is not in the log, or cannot be read".to_string());
                return;
            };
            found += 1;
            let voted = |post: &ForumPostRecord| post.votes_up + post.votes_down > 0;
            if voted(&ours) && !voted(&theirs) {
                problem = Some(format!("the votes on {} are not in the log", ours.post_id));
            } else if (ForumPostRecord { votes_up: ours.votes_up, votes_down: ours.votes_down, ..theirs }) != ours {
                problem = Some(format!("{} is not the same in the log", ours.post_id));
            }
        });
        if problem.is_none() && found != rebuilt.index_len("forum_posts") {
            problem = Some("the log holds posts that were not saved".to_string());
        }
        problem.map_or(Ok(()), Err)
    }

    /// Every account's vote on one post, by voter. Votes counted before voters
    /// were recorded, and not recounted since, are in the score only.
    pub fn votes_on(state: &ProjectionState, channel_id: &str, thread_id: &str, post_id: &str) -> Vec<ForumVoteRecord> {
        let mut votes = Vec::new();
        state.prefix_scan("forum_votes", &encode_key(channel_id, thread_id, post_id), |_key, value| {
            votes.extend(decode_voter(value).ok());
        });
        votes
    }

    /// Remove all soft-deleted records from the `forum_posts` index, and the
    /// votes on them.
    pub fn compact(state: &ProjectionState) -> usize {
        let mut removed = Vec::new();
        state.for_each("forum_posts", |key, value| {
            if decode_record(value).is_ok_and(|post| post.is_deleted) {
                removed.push(key.to_vec());
            }
        });
        for post in removed {
            state.compact_index("forum_votes", |key, _value| key.starts_with(&post));
        }
        state.compact_index("forum_posts", |_key, value| {
            decode_record(value)
                .ok()
                .map_or(false, |r| r.is_deleted)
        })
    }
}

/// The replies to one thread, see [`ForumProjection::replies_by_thread`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ThreadReplies {
    pub count: u64,
    pub last_at_micros: i64,
    pub last_user_id: u64,
    /// One of the replies is marked as the solution.
    pub has_solution: bool,
}

/// What a post says about its author's standing. Read only, never stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandingPost {
    /// The post's key in `forum_posts`; [`ForumProjection::up_votes`] names posts by it.
    pub key: Vec<u8>,
    pub post_id: String,
    pub thread_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub created_at_micros: i64,
    pub is_solution: bool,
    pub is_thread_starter: bool,
}

pub struct ForumProjection;

impl Projection for ForumProjection {
    fn event_type(&self) -> &str {
        "forum_thread_created"
    }

    fn event_types(&self) -> Vec<&str> {
        vec![
            "forum_thread_created",
            "forum_post_created",
            "forum_post_edited",
            "forum_post_deleted",
            "forum_post_voted",
            "forum_post_solution_set",
            "forum_thread_meta_updated",
        ]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        match event.event_type.as_str() {
            "forum_thread_created" => self.apply_thread_created(event, state),
            "forum_post_created" => self.apply_post_created(event, state),
            "forum_post_edited" | "forum_post_deleted" | "forum_thread_meta_updated" => self.apply_whole_post(event, state),
            "forum_post_voted" => self.apply_post_voted(event, state),
            "forum_post_solution_set" => self.apply_post_solution_set(event, state),
            _ => Ok(()),
        }
    }
}

impl ForumProjection {
    fn apply_thread_created(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: ForumPostRecord = decode_record(&event.payload)?;
        record.post_id = format!("post_{:x}", event.commit_seq);
        record.thread_id.clone_from(&record.post_id);
        record.is_thread_starter = true;
        let key = encode_key(&record.channel_id, &record.thread_id, &record.post_id);
        let value = encode_record(&record);
        state.insert("forum_posts", key, value, event.commit_seq);
        Ok(())
    }

    fn apply_post_created(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: ForumPostRecord = decode_record(&event.payload)?;
        record.post_id = format!("post_{:x}", event.commit_seq);
        record.is_thread_starter = false;
        let key = encode_key(&record.channel_id, &record.thread_id, &record.post_id);
        let value = encode_record(&record);
        state.insert("forum_posts", key, value, event.commit_seq);
        Ok(())
    }

    /// An edit, a removal and new thread details carry the whole post, with the
    /// score it had when they were written. Only votes change a score, so a post
    /// that is already here keeps its own.
    fn apply_whole_post(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: ForumPostRecord = decode_record(&event.payload)?;
        let key = encode_key(&record.channel_id, &record.thread_id, &record.post_id);
        if let Some(Ok(stored)) = state.get("forum_posts", &key).map(|bytes| decode_record(&bytes)) {
            (record.votes_up, record.votes_down) = (stored.votes_up, stored.votes_down);
        }
        state.insert("forum_posts", key, encode_record(&record), event.commit_seq);
        Ok(())
    }

    /// One vote per account and post: the same way again changes nothing, the
    /// other way moves it. The log still holds repeats from builds that counted
    /// every press, so this decides, not the route.
    fn apply_post_voted(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let v = decode_vote(&event.payload)?;
        if !matches!(v.direction.as_str(), "up" | "down") {
            return Ok(());
        }
        let key = encode_key(&v.channel_id, &v.thread_id, &v.post_id);
        let Some(Ok(mut record)) = state.get("forum_posts", &key).map(|bytes| decode_record(&bytes)) else {
            return Ok(());
        };
        let voter_key = voter_key(&key, v.actor_user_id);
        // A row this build cannot read (a newer build's) is counted anew; the
        // recount of that start puts it right (`engine::core_projections`).
        let before = state.get("forum_votes", &voter_key).and_then(|bytes| decode_voter(&bytes).ok());
        match before.as_ref().map(|vote| vote.direction.as_str()) {
            Some(same) if same == v.direction => return Ok(()),
            Some("up") => record.votes_up = record.votes_up.saturating_sub(1),
            Some("down") => record.votes_down = record.votes_down.saturating_sub(1),
            _ => {}
        }
        let count = if v.direction == "up" { &mut record.votes_up } else { &mut record.votes_down };
        *count = count.saturating_add(1);
        let vote = ForumVoteRecord {
            voter_user_id: v.actor_user_id,
            direction: v.direction,
            commit_seq: event.commit_seq,
        };
        state.insert("forum_posts", key, encode_record(&record), event.commit_seq);
        state.insert("forum_votes", voter_key, encode_voter(&vote), event.commit_seq);
        Ok(())
    }

    fn apply_post_solution_set(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let s = decode_solution(&event.payload)?;

        // Clear solution on all other posts in this thread
        let mut prefix = Vec::new();
        prefix.extend_from_slice(&(s.channel_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(s.channel_id.as_bytes());
        prefix.extend_from_slice(&(s.thread_id.len() as u64).to_le_bytes());
        prefix.extend_from_slice(s.thread_id.as_bytes());
        let mut updates: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        state.prefix_scan("forum_posts", &prefix, |key, value| {
            if let Ok(mut record) = decode_record(value) {
                if key != s.post_id.as_bytes() && record.is_solution {
                    record.is_solution = false;
                    updates.push((key.to_vec(), encode_record(&record)));
                }
            }
        });
        for (k, v) in updates {
            state.insert("forum_posts", k, v, event.commit_seq);
        }

        // Set solution on the target post
        let key = encode_key(&s.channel_id, &s.thread_id, &s.post_id);
        if let Some(bytes) = state.get("forum_posts", &key) {
            if let Ok(mut record) = decode_record(&bytes) {
                record.is_solution = true;
                let value = encode_record(&record);
                state.insert("forum_posts", key, value, event.commit_seq);
            }
        }
        Ok(())
    }
}

impl QueryableProjection for ForumProjection {
    type Record = ForumPostRecord;
    type Filter = ForumFilter;

    fn query(&self, state: &ProjectionState, filter: &ForumFilter) -> Result<Vec<ForumPostRecord>> {
        let mut results = Vec::new();
        match &filter.channel_id {
            // channel_id is the leading key component; thread_id narrows further.
            Some(channel_id) => {
                let mut prefix = Vec::new();
                prefix.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
                prefix.extend_from_slice(channel_id.as_bytes());
                if let Some(thread_id) = &filter.thread_id {
                    prefix.extend_from_slice(&(thread_id.len() as u64).to_le_bytes());
                    prefix.extend_from_slice(thread_id.as_bytes());
                }
                state.prefix_scan("forum_posts", &prefix, |_key, value| {
                    if let Ok(record) = decode_record(value) {
                        if filter.threads_only && !record.is_thread_starter {
                            return;
                        }
                        if !filter.include_deleted && record.is_deleted {
                            return;
                        }
                        results.push(record);
                    }
                });
            }
            None => {
                state.for_each("forum_posts", |_key, value| {
                    if let Ok(record) = decode_record(value) {
                        if let Some(thread_id) = &filter.thread_id {
                            if &record.thread_id != thread_id {
                                return;
                            }
                        }
                        if filter.threads_only && !record.is_thread_starter {
                            return;
                        }
                        if !filter.include_deleted && record.is_deleted {
                            return;
                        }
                        results.push(record);
                    }
                });
            }
        }
        apply_limit(&mut results, filter.limit);
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_event(seq: u64, event_type: &str, record: &ForumPostRecord) -> DurableEvent {
        DurableEvent {
            commit_seq: seq,
            stream_id: record.channel_id.clone(),
            event_type: event_type.to_string(),
            payload: encode_record(record),
        }
    }

    fn thread_starter() -> ForumPostRecord {
        ForumPostRecord {
            post_id: String::new(),
            thread_id: String::new(),
            channel_id: "ch_forum".into(),
            author_user_id: 42,
            body: "First post!".into(),
            created_at_micros: 1_000_000,
            edited_at_micros: None,
            is_deleted: false,
            is_thread_starter: false,
            title: String::new(),
            tags: Vec::new(),
            votes_up: 0,
            votes_down: 0,
            is_solution: false,
            category: None,
        }
    }

    #[test]
    fn standing_leaves_out_removed_posts_and_removed_threads() {
        let (state, forum) = (ProjectionState::new(), ForumProjection);
        for seq in [1, 2] {
            forum.apply(&make_event(seq, "forum_thread_created", &thread_starter()), &state).unwrap();
        }
        for (seq, thread) in [(3, "post_1"), (4, "post_1"), (5, "post_2")] {
            let reply = ForumPostRecord { thread_id: thread.into(), author_user_id: seq, ..thread_starter() };
            forum.apply(&make_event(seq, "forum_post_created", &reply), &state).unwrap();
            for (vote, voter, direction) in [(seq * 10, 7, "up"), (seq * 10 + 1, 8, "down")] {
                let payload = encode_vote(&VotePayload { post_id: format!("post_{seq:x}"), thread_id: thread.into(), channel_id: "ch_forum".into(),
                    direction: direction.into(), actor_user_id: voter });
                forum.apply(&DurableEvent { commit_seq: vote, stream_id: "ch_forum".into(), event_type: "forum_post_voted".into(), payload }, &state).unwrap();
            }
        }
        for (seq, thread, post) in [(60, "post_1", "post_4"), (61, "post_2", "post_2")] {
            let gone = ForumPostRecord { is_deleted: true, ..ForumProjection::get_post(&state, "ch_forum", thread, post).unwrap().unwrap() };
            forum.apply(&make_event(seq, "forum_post_deleted", &gone), &state).unwrap();
        }
        let posts = ForumProjection::standing_posts(&state);
        let mut left: Vec<&str> = posts.iter().map(|post| post.post_id.as_str()).collect();
        left.sort_unstable();
        assert_eq!(left, ["post_1", "post_3"]);
        let votes = ForumProjection::up_votes(&state);
        assert_eq!(votes.len(), 3, "a vote down is not one up");
        let answer = posts.iter().find(|post| post.post_id == "post_3").unwrap();
        assert_eq!(votes.iter().filter(|(post, _)| *post == answer.key).map(|(_, voter)| *voter).collect::<Vec<_>>(), [7]);
    }

    #[test]
    fn event_type_returns_correct() {
        let proj = ForumProjection;
        assert!(proj.event_types().contains(&"forum_post_created"));
        assert!(proj.event_types().contains(&"forum_post_edited"));
        assert!(proj.event_types().contains(&"forum_post_deleted"));
    }

    #[test]
    fn thread_created_sets_thread_id_from_post_id() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("post_{:x}", event.commit_seq);
        let key = encode_key("ch_forum", &expected_id, &expected_id);
        let stored = state.get("forum_posts", &key).unwrap();
        let decoded = decode_record(&stored).unwrap();
        assert_eq!(decoded.post_id, expected_id);
        assert_eq!(decoded.thread_id, expected_id);
        assert!(decoded.is_thread_starter);
    }

    #[test]
    fn post_created_in_thread() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let mut thread = thread_starter();
        let thread_event = make_event(1, "forum_thread_created", &thread);
        proj.apply(&thread_event, &state).unwrap();
        let thread_id = format!("post_{:x}", thread_event.commit_seq);
        thread.post_id = String::new();
        thread.thread_id = thread_id.clone();
        thread.body = "Reply".into();
        thread.is_thread_starter = false;
        let reply_event = make_event(2, "forum_post_created", &thread);
        proj.apply(&reply_event, &state).unwrap();
        let reply_id = format!("post_{:x}", reply_event.commit_seq);
        let key = encode_key("ch_forum", &thread_id, &reply_id);
        let stored = state.get("forum_posts", &key).unwrap();
        let decoded = decode_record(&stored).unwrap();
        assert_eq!(decoded.body, "Reply");
        assert!(!decoded.is_thread_starter);
    }

    #[test]
    fn edit_overwrites_post() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("post_{:x}", event.commit_seq);
        let key = encode_key("ch_forum", &expected_id, &expected_id);
        let stored = state.get("forum_posts", &key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();
        stored_record.body = "Edited body".into();
        let edit_event = DurableEvent {
            commit_seq: 2,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_edited".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&edit_event, &state).unwrap();
        let decoded = decode_record(&state.get("forum_posts", &key).unwrap()).unwrap();
        assert_eq!(decoded.body, "Edited body");
    }

    #[test]
    fn delete_marks_post() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("post_{:x}", event.commit_seq);
        let key = encode_key("ch_forum", &expected_id, &expected_id);
        let stored = state.get("forum_posts", &key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();
        stored_record.is_deleted = true;
        let delete_event = DurableEvent {
            commit_seq: 2,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_deleted".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&delete_event, &state).unwrap();
        let decoded = decode_record(&state.get("forum_posts", &key).unwrap()).unwrap();
        assert!(decoded.is_deleted);
    }

    #[test]
    fn typed_get_post_after_insert() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("post_{:x}", event.commit_seq);
        let loaded = ForumProjection::get_post(&state, "ch_forum", &expected_id, &expected_id).unwrap().unwrap();
        assert_eq!(loaded.post_id, expected_id);
    }

    #[test]
    fn typed_list_posts_in_thread() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let thread_id = format!("post_{:x}", event.commit_seq);
        // Add a reply
        let mut reply = thread_starter();
        reply.thread_id = thread_id.clone();
        reply.body = "Reply".into();
        reply.is_thread_starter = false;
        let reply_event = make_event(2, "forum_post_created", &reply);
        proj.apply(&reply_event, &state).unwrap();
        let posts = ForumProjection::list_posts(&state, "ch_forum", &thread_id, false).unwrap();
        assert_eq!(posts.len(), 2);
    }

    #[test]
    fn list_posts_filters_deleted() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let thread_id = format!("post_{:x}", event.commit_seq);
        for seq in 2..=4 {
            let mut reply = thread_starter();
            reply.thread_id = thread_id.clone();
            reply.body = format!("Reply {seq}");
            reply.is_thread_starter = false;
            proj.apply(&make_event(seq, "forum_post_created", &reply), &state).unwrap();
        }
        // Delete reply 3.
        let reply3_key = encode_key("ch_forum", &thread_id, &format!("post_{:x}", 3));
        let stored = state.get("forum_posts", &reply3_key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(5, "forum_post_deleted", &deleted), &state).unwrap();

        let all = ForumProjection::list_posts(&state, "ch_forum", &thread_id, false).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|p| !p.is_deleted));

        let with_deleted = ForumProjection::list_posts(&state, "ch_forum", &thread_id, true).unwrap();
        assert_eq!(with_deleted.len(), 4);
        assert!(with_deleted.iter().any(|p| p.is_deleted));
    }

    #[test]
    fn list_threads_filters_deleted() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=3 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            proj.apply(&make_event(seq, "forum_thread_created", &r), &state).unwrap();
        }
        // Delete thread 2.
        let key = encode_key("ch_forum", &format!("post_{:x}", 2), &format!("post_{:x}", 2));
        let stored = state.get("forum_posts", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "forum_post_deleted", &deleted), &state).unwrap();

        let threads = ForumProjection::list_threads(&state, "ch_forum", false).unwrap();
        assert_eq!(threads.len(), 2);
        assert!(threads.iter().all(|t| !t.is_deleted));

        let with_deleted = ForumProjection::list_threads(&state, "ch_forum", true).unwrap();
        assert_eq!(with_deleted.len(), 3);
        assert!(with_deleted.iter().any(|t| t.is_deleted));
    }

    #[test]
    fn replies_are_counted_per_thread_without_removed_and_hidden_ones() {
        let state = ProjectionState::new();
        let save = |channel: &str, thread: &str, post: &str, author: u64, at: i64, deleted: bool, solution: bool| {
            let record = ForumPostRecord {
                post_id: post.into(),
                thread_id: thread.into(),
                channel_id: channel.into(),
                author_user_id: author,
                created_at_micros: at,
                is_deleted: deleted,
                is_solution: solution,
                is_thread_starter: thread == post,
                ..thread_starter()
            };
            state.insert("forum_posts", encode_key(channel, thread, post), encode_record(&record), 1);
        };
        save("ch_forum", "t1", "t1", 1, 10, false, false);
        // Saved out of order: the newest one counts, not the last one read.
        save("ch_forum", "t1", "a", 2, 40, false, false);
        save("ch_forum", "t1", "b", 3, 30, false, true);
        save("ch_forum", "t1", "c", 4, 50, true, false);
        save("ch_forum", "t2", "t2", 1, 20, false, false);
        save("ch_other", "t1", "d", 5, 60, false, false);

        let all = ForumProjection::replies_by_thread(&state, "ch_forum", |_| true);
        assert_eq!(all.len(), 1, "a thread without replies has no row, and another room does not count");
        assert_eq!(all["t1"], ThreadReplies { count: 2, last_at_micros: 40, last_user_id: 2, has_solution: true });

        let later = ForumProjection::replies_by_thread(&state, "ch_forum", |at| at >= 35);
        assert_eq!(
            later["t1"],
            ThreadReplies { count: 1, last_at_micros: 40, last_user_id: 2, has_solution: false },
            "a hidden solution is not given away",
        );
    }

    #[test]
    fn compact_removes_deleted_forum_posts() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=3 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            proj.apply(&make_event(seq, "forum_thread_created", &r), &state).unwrap();
        }
        // Delete thread 2.
        let key = encode_key("ch_forum", &format!("post_{:x}", 2), &format!("post_{:x}", 2));
        let stored = state.get("forum_posts", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "forum_post_deleted", &deleted), &state).unwrap();

        assert_eq!(ForumProjection::list_posts(&state, "ch_forum", &format!("post_{:x}", 2), true).unwrap().len(), 1);
        assert_eq!(ForumProjection::list_threads(&state, "ch_forum", true).unwrap().len(), 3);

        let removed = ForumProjection::compact(&state);
        assert_eq!(removed, 1);

        assert_eq!(ForumProjection::list_threads(&state, "ch_forum", true).unwrap().len(), 2);
    }

    #[test]
    fn typed_list_threads_returns_only_starter_posts() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=2 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            let event = make_event(seq, "forum_thread_created", &r);
            proj.apply(&event, &state).unwrap();
            // Add a reply to each thread
            let thread_id = format!("post_{:x}", event.commit_seq);
            let mut reply = thread_starter();
            reply.thread_id = thread_id;
            reply.body = format!("Reply to {seq}");
            reply.is_thread_starter = false;
            let reply_event = make_event(10 + seq, "forum_post_created", &reply);
            proj.apply(&reply_event, &state).unwrap();
        }
        let threads = ForumProjection::list_threads(&state, "ch_forum", false).unwrap();
        assert_eq!(threads.len(), 2);
        assert!(threads.iter().all(|p| p.is_thread_starter));
    }

    #[test]
    fn bad_payload_returns_error() {
        let state = ProjectionState::new();
        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "ch_forum".into(),
            event_type: "forum_thread_created".into(),
            payload: vec![0xff],
        };
        let result = ForumProjection.apply(&event, &state);
        assert!(result.is_err());
    }

    #[test]
    fn vote_increments_votes_up() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let r = thread_starter();
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let post_id = format!("post_{:x}", event.commit_seq);
        let key = encode_key("ch_forum", &post_id, &post_id);

        // Apply a vote event
        use postcard::to_allocvec;
        #[derive(Serialize)]
        struct TestVotePayload {
            post_id: String,
            thread_id: String,
            channel_id: String,
            direction: String,
            actor_user_id: u64,
        }
        let vote_payload = to_allocvec(&TestVotePayload {
            post_id: post_id.clone(),
            thread_id: post_id.clone(),
            channel_id: "ch_forum".into(),
            direction: "up".into(),
            actor_user_id: 99,
        }).unwrap();
        let vote_event = DurableEvent {
            commit_seq: 2,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_voted".into(),
            payload: vote_payload,
        };
        proj.apply(&vote_event, &state).unwrap();

        let decoded = decode_record(&state.get("forum_posts", &key).unwrap()).unwrap();
        assert_eq!(decoded.votes_up, 1);
        assert_eq!(decoded.votes_down, 0);
    }

    #[test]
    fn mark_solution_sets_flag_and_clears_siblings() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        // Create a thread
        let r = thread_starter();
        let thread_event = make_event(1, "forum_thread_created", &r);
        proj.apply(&thread_event, &state).unwrap();
        let thread_id = format!("post_{:x}", thread_event.commit_seq);

        // Add two replies
        let mut reply1 = thread_starter();
        reply1.thread_id = thread_id.clone();
        reply1.body = "Reply 1".into();
        reply1.is_thread_starter = false;
        let reply1_event = make_event(2, "forum_post_created", &reply1);
        proj.apply(&reply1_event, &state).unwrap();
        let reply1_id = format!("post_{:x}", reply1_event.commit_seq);

        let mut reply2 = thread_starter();
        reply2.thread_id = thread_id.clone();
        reply2.body = "Reply 2".into();
        reply2.is_thread_starter = false;
        let reply2_event = make_event(3, "forum_post_created", &reply2);
        proj.apply(&reply2_event, &state).unwrap();
        let reply2_id = format!("post_{:x}", reply2_event.commit_seq);

        // Mark reply1 as solution
        use postcard::to_allocvec;
        #[derive(Serialize)]
        struct TestSolutionPayload {
            post_id: String,
            thread_id: String,
            channel_id: String,
            actor_user_id: u64,
        }
        let sol_payload = to_allocvec(&TestSolutionPayload {
            post_id: reply1_id.clone(),
            thread_id: thread_id.clone(),
            channel_id: "ch_forum".into(),
            actor_user_id: 42,
        }).unwrap();
        let sol_event = DurableEvent {
            commit_seq: 4,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_solution_set".into(),
            payload: sol_payload,
        };
        proj.apply(&sol_event, &state).unwrap();

        // Check reply1 is solution
        let key1 = encode_key("ch_forum", &thread_id, &reply1_id);
        let decoded1 = decode_record(&state.get("forum_posts", &key1).unwrap()).unwrap();
        assert!(decoded1.is_solution);

        // Check reply2 is NOT solution
        let key2 = encode_key("ch_forum", &thread_id, &reply2_id);
        let decoded2 = decode_record(&state.get("forum_posts", &key2).unwrap()).unwrap();
        assert!(!decoded2.is_solution);

        // Now mark reply2 as solution — reply1 should be cleared
        let sol_payload2 = to_allocvec(&TestSolutionPayload {
            post_id: reply2_id.clone(),
            thread_id: thread_id.clone(),
            channel_id: "ch_forum".into(),
            actor_user_id: 42,
        }).unwrap();
        let sol_event2 = DurableEvent {
            commit_seq: 5,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_solution_set".into(),
            payload: sol_payload2,
        };
        proj.apply(&sol_event2, &state).unwrap();

        let decoded1b = decode_record(&state.get("forum_posts", &key1).unwrap()).unwrap();
        assert!(!decoded1b.is_solution);

        let decoded2b = decode_record(&state.get("forum_posts", &key2).unwrap()).unwrap();
        assert!(decoded2b.is_solution);
    }

    #[test]
    fn thread_created_round_trips_title() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let mut r = thread_starter();
        r.title = "My Thread Title".into();
        r.tags = vec!["bug".into(), "discussion".into()];
        r.category = Some("general".into());
        let event = make_event(1, "forum_thread_created", &r);
        proj.apply(&event, &state).unwrap();
        let post_id = format!("post_{:x}", event.commit_seq);
        let loaded = ForumProjection::get_post(&state, "ch_forum", &post_id, &post_id).unwrap().unwrap();
        assert_eq!(loaded.title, "My Thread Title");
        assert_eq!(loaded.tags, vec!["bug", "discussion"]);
        assert_eq!(loaded.category, Some("general".into()));
    }

    // --- ForumProjection query tests ---------------------------------------

    #[test]
    fn query_by_channel_uses_prefix() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=2 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            proj.apply(&make_event(seq, "forum_thread_created", &r), &state).unwrap();
        }
        let other = thread_starter();
        proj.apply(&make_event(9, "forum_thread_created", &other), &state).unwrap();

        let results = proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), ..Default::default() }).unwrap();
        assert_eq!(results.len(), 3);
    }

    #[test]
    fn query_threads_only_returns_starters() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let ev = make_event(1, "forum_thread_created", &thread_starter());
        proj.apply(&ev, &state).unwrap();
        let thread_id = format!("post_{:x}", ev.commit_seq);
        for seq in 2..=3 {
            let mut reply = thread_starter();
            reply.thread_id = thread_id.clone();
            reply.body = format!("Reply {seq}");
            reply.is_thread_starter = false;
            proj.apply(&make_event(seq, "forum_post_created", &reply), &state).unwrap();
        }
        let threads = proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), threads_only: true, ..Default::default() }).unwrap();
        assert_eq!(threads.len(), 1);
        assert!(threads[0].is_thread_starter);
    }

    #[test]
    fn query_by_thread_narrows() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        let ev = make_event(1, "forum_thread_created", &thread_starter());
        proj.apply(&ev, &state).unwrap();
        let thread_id = format!("post_{:x}", ev.commit_seq);
        for seq in 2..=4 {
            let mut reply = thread_starter();
            reply.thread_id = thread_id.clone();
            reply.body = format!("Reply {seq}");
            reply.is_thread_starter = false;
            proj.apply(&make_event(seq, "forum_post_created", &reply), &state).unwrap();
        }
        let results = proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), thread_id: Some(thread_id), ..Default::default() }).unwrap();
        assert_eq!(results.len(), 4);
    }

    #[test]
    fn query_filters_deleted_threads() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=2 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            proj.apply(&make_event(seq, "forum_thread_created", &r), &state).unwrap();
        }
        let key = encode_key("ch_forum", &format!("post_{:x}", 2), &format!("post_{:x}", 2));
        let stored = state.get("forum_posts", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(3, "forum_post_deleted", &deleted), &state).unwrap();

        assert_eq!(proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), ..Default::default() }).unwrap().len(), 1);
        assert_eq!(proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), include_deleted: true, ..Default::default() }).unwrap().len(), 2);
    }

    #[test]
    fn query_limit_truncates() {
        let state = ProjectionState::new();
        let proj = ForumProjection;
        for seq in 1..=4 {
            let mut r = thread_starter();
            r.body = format!("Thread {seq}");
            proj.apply(&make_event(seq, "forum_thread_created", &r), &state).unwrap();
        }
        let results = proj.query(&state, &ForumFilter { channel_id: Some("ch_forum".into()), limit: Some(2), ..Default::default() }).unwrap();
        assert_eq!(results.len(), 2);
    }

    fn cast(proj: &ForumProjection, state: &ProjectionState, seq: u64, voter: u64, direction: &str) {
        let vote = VotePayload {
            post_id: "post_1".into(),
            thread_id: "post_1".into(),
            channel_id: "ch_forum".into(),
            direction: direction.into(),
            actor_user_id: voter,
        };
        let event = DurableEvent {
            commit_seq: seq,
            stream_id: "ch_forum".into(),
            event_type: "forum_post_voted".into(),
            payload: encode_vote(&vote),
        };
        proj.apply(&event, state).unwrap();
    }

    fn voted_thread() -> (ForumProjection, ProjectionState) {
        let (proj, state) = (ForumProjection, ProjectionState::new());
        let starter = ForumPostRecord { votes_up: 0, votes_down: 0, ..thread_starter() };
        proj.apply(&make_event(1, "forum_thread_created", &starter), &state).unwrap();
        (proj, state)
    }

    fn stored(state: &ProjectionState) -> ForumPostRecord {
        ForumProjection::get_post(state, "ch_forum", "post_1", "post_1").unwrap().unwrap()
    }

    #[test]
    fn an_accounts_vote_counts_once_and_can_be_switched() {
        let (proj, state) = voted_thread();
        let mut seq = 1;
        let mut after = |voter, direction| {
            seq += 1;
            cast(&proj, &state, seq, voter, direction);
            (stored(&state).votes_up, stored(&state).votes_down)
        };
        assert_eq!(after(11, "up"), (1, 0));
        assert_eq!(after(11, "up"), (1, 0));
        assert_eq!(after(12, "up"), (2, 0));
        assert_eq!(after(11, "down"), (1, 1));
        assert_eq!(after(11, "down"), (1, 1));
        assert_eq!(after(11, "sideways"), (1, 1));
        let votes = ForumProjection::votes_on(&state, "ch_forum", "post_1", "post_1");
        assert_eq!(votes.iter().map(|vote| (vote.voter_user_id, vote.direction.as_str(), vote.commit_seq)).collect::<Vec<_>>(), [(11, "down", 5), (12, "up", 4)]);
    }

    /// The score in the payload of an edit is the one of the moment it was
    /// written, by a build that may have counted repeats.
    #[test]
    fn only_votes_change_a_score() {
        let (proj, state) = voted_thread();
        cast(&proj, &state, 2, 11, "up");
        for (seq, event_type) in [(3, "forum_post_edited"), (4, "forum_thread_meta_updated"), (5, "forum_post_deleted")] {
            let edited = ForumPostRecord { body: event_type.into(), votes_up: 50, votes_down: 7, ..stored(&state) };
            proj.apply(&make_event(seq, event_type, &edited), &state).unwrap();
            let post = stored(&state);
            assert_eq!((post.votes_up, post.votes_down, post.body.as_str()), (1, 0, event_type));
        }
    }

    #[test]
    fn compact_takes_the_votes_on_a_removed_post_along() {
        let (proj, state) = voted_thread();
        proj.apply(&make_event(2, "forum_thread_created", &thread_starter()), &state).unwrap();
        cast(&proj, &state, 3, 11, "up");
        cast(&proj, &state, 4, 12, "down");
        assert_eq!(ForumProjection::compact(&state), 0);
        assert_eq!(state.index_len("forum_votes"), 2);
        let removed = ForumPostRecord { is_deleted: true, ..stored(&state) };
        proj.apply(&make_event(5, "forum_post_deleted", &removed), &state).unwrap();
        assert_eq!(ForumProjection::compact(&state), 1);
        assert_eq!((state.index_len("forum_votes"), state.index_len("forum_posts")), (0, 1));
    }
}
