//! One account, one vote on a forum post; the AIs of one member share one next to
//! it; in a human space no AI votes. All data is made up.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, Bot, World};
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore, projections::forum};

struct Forum {
    w: World,
    room: String,
    posts: String,
    thread: String,
}

impl Forum {
    async fn new() -> Self {
        let w = world().await;
        let room = w.room("Forum", ChannelKind::Forum, &[w.owner, w.hana, w.milo]).await;
        let thread = w.state.wdb.create_forum_thread(&room, "Words", w.milo, Some("T"), None, None).await.unwrap();
        let posts = format!("/forum/{room}/threads/{thread}/posts");
        Self { w, room, posts, thread }
    }

    async fn vote(&self, who: &str, direction: &str) -> (u16, Value) {
        self.w.call(Method::POST, &format!("{}/{}/vote", self.posts, self.thread), who, json!({"direction": direction})).await
    }

    /// The first post, as the list of posts and the list of threads both show it. The list of
    /// threads adds what it knows of the replies, and nothing else may differ.
    async fn seen(&self, who: &str) -> Value {
        let (status, posts) = self.w.call(Method::GET, &self.posts, who, json!({})).await;
        assert_eq!(status, 200, "{posts}");
        let (_, mut threads) = self.w.call(Method::GET, &format!("/forum/{}/threads", self.room), who, json!({})).await;
        let row = threads["threads"][0].as_object_mut().expect("a thread");
        for of_replies in ["reply_count", "last_reply_at_micros", "last_reply_user_id", "has_solution"] {
            assert!(row.remove(of_replies).is_some(), "the list of threads lacks {of_replies}");
        }
        assert_eq!(posts["posts"][0], threads["threads"][0]);
        posts["posts"][0].clone()
    }

    fn commits(&self) -> u64 {
        self.w.state.wdb.engine().projection_state().applied_commit_seq()
    }

    /// An AI of a member, approved by the owner.
    async fn ai_of(&self, member: u64, name: &str) -> Bot {
        let bot = self.w.bot(name, &[&self.room]).await;
        let Ok(Ok(request)) = self.w.state.member_ais.ask(member, name, "") else { panic!("not asked") };
        assert!(matches!(self.w.state.member_ais.decide(&request, Some(bot.id), None, self.w.owner as i64), Ok(Ok(()))));
        bot
    }
}

/// Score, the part of AIs, and the caller's own vote.
fn brief(post: &Value) -> Value {
    json!([post["votes_up"], post["votes_down"], post["ai_votes_up"], post["ai_votes_down"], post["my_vote"]])
}

#[tokio::test]
async fn a_second_vote_changes_nothing_and_the_other_way_switches_it() {
    let f = Forum::new().await;
    let (milo, hana) = (f.w.person(f.w.milo), f.w.person(f.w.hana));
    assert_eq!(brief(&f.vote(&milo, "up").await.1), json!([1, 0, 0, 0, "up"]));
    let before = f.commits();
    assert_eq!(brief(&f.vote(&milo, "up").await.1), json!([1, 0, 0, 0, "up"]));
    assert_eq!(f.commits(), before, "a repeated vote was written");
    assert_eq!(brief(&f.vote(&milo, "down").await.1), json!([0, 1, 0, 0, "down"]));
    assert_eq!(brief(&f.vote(&hana, "up").await.1), json!([1, 1, 0, 0, "up"]));
    assert_eq!(f.vote(&milo, "sideways").await.0, 400);
    assert_eq!(brief(&f.seen(&milo).await), json!([1, 1, 0, 0, "down"]));
    assert_eq!(brief(&f.seen(&f.w.person(f.w.owner)).await), json!([1, 1, 0, 0, null]));

    // An edit, a solution and a new start keep the scores and the votes.
    let edit = format!("{}/{}", f.posts, f.thread);
    let (_, edited) = f.w.call(Method::PUT, &edit, &milo, json!({"body": "Other words", "title": "T"})).await;
    assert_eq!(brief(&edited), json!([1, 1, 0, 0, "down"]), "{edited}");
    let Forum { w, room, posts, thread } = f;
    let f = Forum { w: w.restart().await, room, posts, thread };
    assert_eq!(brief(&f.seen(&f.w.person(f.w.milo)).await), json!([1, 1, 0, 0, "down"]));
}

/// Ten presses at the same moment are one vote.
#[tokio::test]
async fn presses_at_the_same_moment_count_once() {
    let f = Forum::new().await;
    let milo = f.w.person(f.w.milo);
    let answers = futures::future::join_all((0..10).map(|_| f.vote(&milo, "up"))).await;
    assert!(answers.iter().all(|(status, _)| *status == 200));
    assert_eq!(brief(&f.seen(&milo).await), json!([1, 0, 0, 0, "up"]));
}

/// Owner's answer K4 and the choice of 23 December: AIs may vote, and all AIs of
/// one member together are one vote next to the member's own.
#[tokio::test]
async fn the_ais_of_one_member_share_one_vote() {
    let f = Forum::new().await;
    let (hana, milo) = (f.w.person(f.w.hana), f.w.person(f.w.milo));
    let one = f.ai_of(f.w.hana, "one").await;
    let two = f.ai_of(f.w.hana, "two").await;
    let other = f.ai_of(f.w.milo, "other").await;
    let (house, helper) = (f.w.bot("house", &[&f.room]).await, f.w.bot("helper", &[&f.room]).await);
    f.vote(&hana, "up").await;
    assert_eq!(brief(&f.vote(&one.key, "up").await.1), json!([2, 0, 1, 0, "up"]));
    assert_eq!(brief(&f.vote(&two.key, "up").await.1), json!([2, 0, 1, 0, "up"]), "one vote together");
    assert_eq!(brief(&f.vote(&two.key, "down").await.1), json!([1, 1, 0, 1, "down"]), "the last one counts");
    assert_eq!(brief(&f.vote(&other.key, "up").await.1), json!([2, 1, 1, 1, "up"]), "another member's AI is another vote");
    // The AIs nobody keeps are the owner's.
    f.vote(&house.key, "up").await;
    assert_eq!(brief(&f.vote(&helper.key, "up").await.1), json!([3, 1, 2, 1, "up"]));
    assert_eq!(brief(&f.seen(&milo).await), json!([3, 1, 2, 1, null]));
    // The bot log has each of them once, with ids only.
    let log = f.w.log(one.id).await;
    assert_eq!((log.len(), &log[0]["event"], &log[0]["targetId"]), (1, &json!("forum_post_voted"), &json!(f.thread)));
}

#[tokio::test]
async fn a_human_space_leaves_ai_votes_out_and_takes_no_new_ones() {
    let f = Forum::new().await;
    let (milo, owner) = (f.w.person(f.w.milo), f.w.person(f.w.owner));
    let ai = f.ai_of(f.w.hana, "one").await;
    f.vote(&milo, "up").await;
    f.vote(&ai.key, "up").await;
    let post = f.seen(&milo).await;
    assert_eq!((brief(&post), &post["ai_votes_left_out"]), (json!([2, 0, 1, 0, "up"]), &json!(false)));
    let mark = format!("/server-center/ai-spaces/{}", f.room);
    let (status, answer) = f.w.call(Method::PUT, &mark, &owner, json!({"mode": "human"})).await;
    assert_eq!(status, 200, "{answer}");
    let post = f.seen(&milo).await;
    assert_eq!((brief(&post), &post["ai_votes_left_out"]), (json!([1, 0, 0, 0, "up"]), &json!(true)));
    let before = f.commits();
    assert_eq!(f.vote(&ai.key, "down").await.0, 403);
    assert_eq!(f.commits(), before);
    // Open to AIs again: the vote is there again.
    f.w.call(Method::PUT, &mark, &owner, json!({"mode": "ai"})).await;
    assert_eq!(brief(&f.seen(&milo).await), json!([2, 0, 1, 0, "up"]));
}

/// A guest is refused, also one who sees the scores, and reads no vote as theirs.
#[tokio::test]
async fn a_guest_reads_the_score_and_cannot_vote() {
    let f = Forum::new().await;
    f.vote(&f.w.person(f.w.milo), "up").await;
    let guest = f.w.guest("visitor", &f.room).await;
    let guest = f.w.as_guest(guest);
    let (status, why) = f.vote(&guest, "up").await;
    assert_eq!((status, &why["error"]), (403, &json!("Guests cannot vote on forum posts")));
    assert_eq!(brief(&f.seen(&guest).await), json!([1, 0, 0, 0, null]));
}

/// Votes whose voters nobody recorded: here from the text of the post itself.
#[tokio::test]
async fn votes_without_a_known_voter_stay_in_the_score_and_are_named() {
    let f = Forum::new().await;
    let engine = f.w.state.wdb.engine();
    let mut stored = forum::ForumProjection::get_post(engine.projection_state(), &f.room, &f.thread, &f.thread).unwrap().unwrap();
    stored.votes_up = 3;
    let key = forum::encode_key(&f.room, &f.thread, &f.thread);
    engine.change_tables(move |state| state.insert("forum_posts", key, forum::encode_record(&stored))).await.unwrap();
    let milo = f.w.person(f.w.milo);
    f.vote(&milo, "up").await;
    let post = f.seen(&milo).await;
    assert_eq!((brief(&post), &post["unattributed_up"], &post["unattributed_down"]), (json!([4, 0, 0, 0, "up"]), &json!(3), &json!(0)));
}

/// AIs have the same limit here as for other writes outside chat.
#[tokio::test]
async fn an_ai_can_only_vote_so_often_a_minute() {
    let f = Forum::new().await;
    let ai = f.w.bot("eager", &[&f.room]).await;
    let mut last = 0;
    for turn in 0..21 {
        last = f.vote(&ai.key, if turn % 2 == 0 { "up" } else { "down" }).await.0;
    }
    assert_eq!(last, 429);
}
