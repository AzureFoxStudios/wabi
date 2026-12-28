//! A forum's labels, scores and awards: who may set, give and take them, what
//! counts, and what is there after a restart. Made-up accounts only.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
#[allow(dead_code)]
mod private_chat_server;
use private_chat_server::Server;

struct Forum {
    s: Server,
    room: String,
}

impl Forum {
    async fn new() -> Self {
        let s = Server::start().await;
        let room = s.state.wdb.create_channel("forum", ChannelKind::Forum, s.owner, false).await.unwrap();
        for account in [s.owner, s.admin, s.anna, s.ben, s.outsider, s.guest, s.bot] {
            s.state.wdb.add_channel_member(&room, account, MemberRole::Member).await.unwrap();
        }
        Self { s, room }
    }

    async fn post(&self, path: &str, by: u64, body: Value) -> String {
        let (status, made) = self.s.call("POST", &format!("/forum/{}/{path}", self.room), by, body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {made}");
        made["post_id"].as_str().unwrap().to_owned()
    }

    /// `asker` asks, `writer` answers, and the asker takes that as the solution.
    async fn solved(&self, asker: u64, writer: u64) -> (String, String) {
        let thread = self.post("threads", asker, json!({"title": "How?", "body": "It stops."})).await;
        let answer = self.post(&format!("threads/{thread}/posts"), writer, json!({"body": "Like this."})).await;
        self.post(&format!("threads/{thread}/posts/{answer}/solution"), asker, Value::Null).await;
        (thread, answer)
    }

    async fn extras(&self, reader: u64) -> Value {
        let (status, extras) = self.s.get(&format!("/forum/{}/extras", self.room), reader).await;
        assert_eq!(status, StatusCode::OK, "{extras}");
        extras
    }

    async fn give(&self, by: u64, (thread, post): (&str, &str), why: &str) -> (StatusCode, Value) {
        self.s.call("POST", &format!("/forum/{}/threads/{thread}/posts/{post}/award", self.room), by, json!({ "why": why })).await
    }
}

#[tokio::test]
async fn a_score_counts_people_and_solutions_and_follows_what_is_taken_back() {
    let f = Forum::new().await;
    let (anna, ben) = (f.s.anna, f.s.ben);
    let (thread, answer) = f.solved(anna, ben).await;
    for (voter, direction) in [(anna, "up"), (f.s.outsider, "up"), (f.s.admin, "down"), (ben, "up"), (f.s.bot, "up")] {
        f.post(&format!("threads/{thread}/posts/{answer}/vote"), voter, json!({ "direction": direction })).await;
    }
    let extras = f.extras(anna).await;
    assert_eq!(extras["people"], json!({ ben.to_string(): {"score": 7, "useful": 2, "solved": 1, "awards": 0} }),
        "two people and a solution; not the vote down, their own or the AI's");
    // A switched vote and another solution move the score.
    f.post(&format!("threads/{thread}/posts/{answer}/vote"), anna, json!({"direction": "down"})).await;
    let better = f.post(&format!("threads/{thread}/posts"), f.s.outsider, json!({"body": "Better."})).await;
    f.post(&format!("threads/{thread}/posts/{better}/solution"), anna, Value::Null).await;
    let people = f.extras(anna).await["people"].clone();
    assert_eq!(people[ben.to_string()]["score"], 1);
    assert_eq!(people[f.s.outsider.to_string()]["score"], 5);
    let (status, _) = f.s.call("DELETE", &format!("/forum/{}/threads/{thread}/posts/{thread}", f.room), anna, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(f.extras(anna).await["people"], json!({}), "a removed thread counts for nobody");
}

#[tokio::test]
async fn an_award_is_earned_given_once_with_a_reason_and_seen_by_all() {
    let f = Forum::new().await;
    let (anna, ben) = (f.s.anna, f.s.ben);
    let good = f.post("threads", f.s.outsider, json!({"title": "My map", "body": "Every path."})).await;
    let on_map = (good.as_str(), good.as_str());
    assert_eq!(f.give(ben, on_map, "Lovely").await.0, StatusCode::CONFLICT, "nobody starts with one");
    let (thread, answer) = f.solved(anna, ben).await;
    assert_eq!(f.extras(ben).await["toGive"], 1);
    assert_eq!(f.extras(anna).await["toGive"], 0, "asking earns nothing");

    assert_eq!(f.give(ben, (&thread, &answer), "Me").await.0, StatusCode::BAD_REQUEST, "not for oneself");
    assert_eq!(f.give(ben, on_map, "  ").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(f.give(ben, on_map, &"a".repeat(201)).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(f.give(ben, (&good, "post_ffff"), "Gone").await.0, StatusCode::NOT_FOUND);
    for refused in [f.s.guest, f.s.bot] {
        assert_eq!(f.give(refused, on_map, "Hi").await.0, StatusCode::FORBIDDEN);
    }
    // Somebody with a timeout gives nothing.
    let bans = f.s.state.get_blacklist().await.unwrap();
    bans.restrict_channel(&f.room, ben as i64, "cool off", Some(chrono::Utc::now().timestamp() as u64 + 3600)).await.unwrap();
    assert_eq!(f.give(ben, on_map, "Hi").await.0, StatusCode::FORBIDDEN);
    bans.remove_channel_restriction(&f.room, ben as i64, true).await.unwrap();
    drop(bans);
    // Ten at once spend it once.
    let tries = futures::future::join_all((0..10).map(|_| f.give(ben, on_map, " Every path is there. "))).await;
    assert_eq!(tries.iter().filter(|(status, _)| *status == StatusCode::OK).count(), 1, "{tries:?}");

    let extras = f.extras(anna).await;
    let award = &extras["awards"][0];
    assert_eq!((&award["postId"], &award["givenBy"], &award["why"], &award["canRemove"]), (&json!(good), &json!(ben), &json!("Every path is there."), &json!(false)));
    assert_eq!(extras["people"][f.s.outsider.to_string()]["awards"], 1);
    assert_eq!(f.extras(ben).await["toGive"], 0);

    // It is there after a restart, and the file says nothing but this.
    let after = Forum { s: f.s.after_a_crash().await, room: f.room.clone() };
    assert_eq!(after.extras(anna).await["awards"], extras["awards"]);

    // Members cannot take it off, staff can, and it is not given back.
    let path = format!("/forum/{}/awards/{}", f.room, award["id"].as_str().unwrap());
    assert_eq!(f.s.call("DELETE", &path, f.s.outsider, Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(f.extras(f.s.admin).await["awards"][0]["canRemove"], true);
    assert_eq!(f.s.call("DELETE", &path, f.s.admin, Value::Null).await.0, StatusCode::OK);
    assert_eq!(f.extras(ben).await["awards"], json!([]));
    assert_eq!(f.extras(ben).await["toGive"], 0);
    assert!(!std::fs::read_to_string(f.s.file("forum_extras.json")).unwrap().contains("Every path"), "the words are gone too");
}

#[tokio::test]
async fn staff_set_the_labels_of_a_forum_and_everybody_reads_them() {
    let f = Forum::new().await;
    let path = format!("/forum/{}/labels", f.room);
    let labels = json!({"labels": [{"name": "Bug", "about": "Something broke."}, {"name": " Show and  tell "}]});
    for refused in [f.s.anna, f.s.guest, f.s.bot] {
        assert_eq!(f.s.call("PUT", &path, refused, labels.clone()).await.0, StatusCode::FORBIDDEN);
        assert_eq!(f.extras(refused).await["canSetLabels"], false);
    }
    assert_eq!(f.s.call("PUT", &path, f.s.admin, labels).await.0, StatusCode::OK);
    let kept = json!([{"name": "Bug", "about": "Something broke."}, {"name": "Show and tell", "about": ""}]);
    assert_eq!(f.extras(f.s.guest).await["labels"], kept);
    assert_eq!(f.extras(f.s.admin).await["canSetLabels"], true);
    assert_eq!(f.s.call("PUT", &path, f.s.admin, json!({"labels": [{"name": "a"}, {"name": "A"}]})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(f.extras(f.s.anna).await["labels"], kept, "a refused list changes nothing");

    // A file that cannot be read: threads go on, nothing is given or written over.
    std::fs::write(f.s.file("forum_extras.json"), "{ half").unwrap();
    let hurt = Forum { s: f.s.after_a_crash().await, room: f.room.clone() };
    let (_, _) = hurt.solved(f.s.anna, f.s.ben).await;
    let extras = hurt.extras(f.s.ben).await;
    assert_eq!((&extras["unreadable"], &extras["labels"], &extras["toGive"]), (&json!(true), &json!([]), &json!(0)));
    assert_eq!(hurt.s.call("PUT", &path, f.s.admin, json!({"labels": []})).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(std::fs::read_to_string(hurt.s.file("forum_extras.json")).unwrap(), "{ half");
}

#[tokio::test]
async fn a_room_somebody_cannot_open_tells_them_nothing() {
    let f = Forum::new().await;
    let closed = f.s.state.wdb.create_channel("staff-forum", ChannelKind::Forum, f.s.owner, true).await.unwrap();
    f.s.state.wdb.add_channel_member(&closed, f.s.admin, MemberRole::Member).await.unwrap();
    for (method, path, body) in [
        ("GET", format!("/forum/{closed}/extras"), Value::Null),
        ("PUT", format!("/forum/{closed}/labels"), json!({"labels": []})),
        ("POST", format!("/forum/{closed}/threads/post_1/posts/post_1/award"), json!({"why": "Hi"})),
        ("DELETE", format!("/forum/{closed}/awards/x"), Value::Null),
    ] {
        let (status, answer) = f.s.call(method, &path, f.s.anna, body).await;
        assert!([StatusCode::FORBIDDEN, StatusCode::NOT_FOUND].contains(&status), "{method} {path}: {status} {answer}");
    }
}
