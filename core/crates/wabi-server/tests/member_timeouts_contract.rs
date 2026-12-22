//! Ending timeouts: one lift ends every community timeout of a member, from a
//! report or from their profile, all or nothing. Made-up accounts only.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, domain::MemberRole, engine::wabi_store::WabiStore};

#[path = "fixtures/ai_space_server.rs"]
mod server;
use server::Server;

struct World {
    s: Server,
    a: String,
    b: String,
    c: String,
    dm: String,
}

impl World {
    async fn new() -> Self {
        let s = Server::start().await;
        let mut rooms = Vec::new();
        for name in ["a", "b", "c"] {
            let room = s.room(name, ChannelKind::Text).await;
            for user in [s.owner, s.admin, s.moderator] {
                s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
            }
            rooms.push(room);
        }
        let [a, b, c] = <[String; 3]>::try_from(rooms).unwrap();
        let dm = format!("dm-user-{}-user-{}", s.member.min(s.owner), s.member.max(s.owner));
        let names = [format!("user-{}", s.member), format!("user-{}", s.owner)];
        s.state.wdb.create_dm_channel(&dm, "dm", Some(&names), s.member as i64).await.unwrap();
        Self { s, a, b, c, dm }
    }

    async fn report(&self, room: &str, about: u64) -> String {
        let message = self.s.state.wdb.send_message(room, about, "reported", false, &[]).await.unwrap();
        let body = json!({"channelId": room, "messageId": message, "reason": "spam"});
        let (status, reply) = self.s.call("POST", "/server-center/reports", &self.s.bearer(self.s.owner), body).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        reply["report"]["id"].as_str().unwrap().into()
    }

    async fn act(&self, by: u64, report: &str, kind: &str) -> (StatusCode, Value) {
        let body = json!({"kind": kind, "minutes": 60, "reason": "spam again"});
        self.s.call("POST", &format!("/server-center/reports/{report}/action"), &self.s.bearer(by), body).await
    }

    async fn time_out(&self, by: u64, report: &str) {
        let (status, reply) = self.act(by, report, "channel_timeout").await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }

    /// As a safety rule or a hand-written line leaves it: no report, no placer.
    async fn line(&self, room: &str, user: u64) {
        let until = chrono::Utc::now().timestamp() as u64 + 600;
        self.s.state.get_blacklist().await.unwrap().restrict_channel(room, user as i64, "Safety rule: turnips", Some(until)).await.unwrap();
    }

    async fn posts(&self, user: u64, room: &str) -> bool {
        self.s.call("POST", "/messages", &self.s.bearer(user), json!({"channel_id": room, "content": "hi"})).await.0 == StatusCode::OK
    }

    async fn look(&self, by: u64, at: u64) -> (StatusCode, Value) {
        self.s.call("GET", &format!("/server-center/members/{at}/timeouts"), &self.s.bearer(by), json!(null)).await
    }

    async fn lift(&self, by: u64, at: u64) -> (StatusCode, Value) {
        self.s.call("POST", &format!("/server-center/members/{at}/timeouts/lift"), &self.s.bearer(by), json!(null)).await
    }

    fn switch_on(&self) {
        std::fs::write(self.s.dir.path().join("admin_policies.json"), json!({"staff_peer_actions": {"adminsOnAdmins": true}}).to_string()).unwrap();
    }

    fn center(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.s.dir.path().join("server_center.json")).unwrap()).unwrap()
    }

    fn last_action(&self, report: &str) -> Value {
        let center = self.center();
        let report = center["reports"].as_array().unwrap().iter().find(|row| row["id"] == report).unwrap();
        report["actions"].as_array().unwrap().last().unwrap().clone()
    }
}

#[tokio::test]
async fn lifting_from_one_report_ends_every_community_timeout() {
    let w = World::new().await;
    let member = w.s.member;
    let (first, second) = (w.report(&w.a, member).await, w.report(&w.b, member).await);
    w.time_out(w.s.owner, &first).await;
    w.time_out(w.s.owner, &second).await;
    w.line(&w.dm, member).await;
    assert!(!w.posts(member, &w.c).await);
    let (status, reply) = w.act(w.s.moderator, &first, "lift_channel_timeout").await;
    assert_eq!((status, &reply["liftedCount"]), (StatusCode::OK, &json!(2)), "{reply}");
    assert!(w.posts(member, &w.c).await);
    let list = w.s.state.get_blacklist().await.unwrap();
    assert!(list.is_channel_timed_out(&w.a, member as i64).await.is_none() && list.is_channel_timed_out(&w.b, member as i64).await.is_none());
    assert!(list.is_channel_timed_out(&w.dm, member as i64).await.is_some(), "a private chat was touched");
    let noted = w.last_action(&second);
    assert_eq!((&noted["kind"], &noted["outcome"], &noted["actorUserId"]), (&json!("lift_channel_timeout"), &json!("applied"), &json!(w.s.moderator)));
    assert!(noted["reason"].as_str().unwrap().contains(&first), "{noted}");
}

#[tokio::test]
async fn staff_end_a_safety_rule_timeout_from_the_profile() {
    let w = World::new().await;
    let member = w.s.member;
    let report = w.report(&w.a, member).await;
    w.time_out(w.s.owner, &report).await;
    w.line(&w.b, member).await;
    let (status, seen) = w.look(w.s.moderator, member).await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    let rows = seen["timeouts"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!((&rows[0]["source"], &rows[0]["reason"]), (&json!("no_report"), &json!(null)));
    assert_eq!((&rows[1]["source"], &rows[1]["reason"]), (&json!("report"), &json!("spam again")));
    let ends = w.s.state.get_blacklist().await.unwrap().is_channel_timed_out(&w.a, member as i64).await.unwrap().expires_at.unwrap();
    assert_eq!(chrono::DateTime::parse_from_rfc3339(rows[1]["until"].as_str().unwrap()).unwrap().timestamp() as u64, ends);
    assert_eq!(seen["canLift"], true);
    let raw = seen.to_string();
    for hidden in [&w.a, &w.b, "turnips", &report] {
        assert!(!raw.contains(hidden), "{hidden} was told: {raw}");
    }
    // Looking changed nothing.
    assert!(!w.posts(member, &w.c).await);
    assert_eq!(w.lift(w.s.moderator, member).await, (StatusCode::OK, json!({"liftedCount": 2})));
    assert!(w.posts(member, &w.c).await);
    assert_eq!(w.lift(w.s.moderator, member).await, (StatusCode::OK, json!({"liftedCount": 0})));
    assert_eq!(w.look(w.s.moderator, member).await.1, json!({"timeouts": [], "canLift": true}));
    assert_eq!(w.last_action(&report)["kind"], "lift_channel_timeout");
    let journal = w.center()["memberActions"].clone();
    assert_eq!(journal.as_array().unwrap().len(), 1, "{journal}");
    assert_eq!((&journal[0]["actorUserId"], &journal[0]["targetUserId"], &journal[0]["liftedCount"], &journal[0]["outcome"]),
        (&json!(w.s.moderator), &json!(member), &json!(2), &json!("applied")));
}

#[tokio::test]
async fn nobody_looks_at_or_ends_a_timeout_above_their_rank() {
    let w = World::new().await;
    let s = &w.s;
    let second_admin = s.state.wdb.create_user("admin-2", None, "registered-test-hash").await.unwrap();
    s.state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": second_admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": s.owner})).await.unwrap();
    for user in [s.member, s.moderator, s.admin, s.owner] {
        w.line(&w.a, user).await;
    }
    for (by, at) in [
        (s.member, s.member), (s.member, s.moderator), (s.moderator, s.moderator), (s.moderator, s.admin),
        (s.admin, s.admin), (s.admin, s.owner), (s.moderator, s.owner), (s.owner, s.owner), (second_admin, s.admin),
    ] {
        for (status, reply) in [w.look(by, at).await, w.lift(by, at).await] {
            assert_eq!(status, StatusCode::FORBIDDEN, "{by} on {at}: {reply}");
            assert!(reply.get("timeouts").is_none() && !reply.to_string().contains("until"), "{reply}");
        }
    }
    let list = s.state.get_blacklist().await.unwrap();
    assert!(list.is_channel_timed_out(&w.a, s.admin as i64).await.is_some());
    assert_eq!(w.lift(s.owner, 987_654).await.0, StatusCode::NOT_FOUND);

    // The switch lets the other admin look, and end what an admin placed; not
    // what nobody is recorded for, nor what the owner placed.
    w.switch_on();
    let (status, seen) = w.look(second_admin, s.admin).await;
    assert_eq!((status, &seen["canLift"]), (StatusCode::OK, &json!(false)), "{seen}");
    let (status, reply) = w.lift(second_admin, s.admin).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some("This restriction has no recorded placer; only the owner can lift or replace it")));
    assert_eq!(w.lift(s.owner, s.admin).await.1["liftedCount"], 1);
    let report = w.report(&w.b, s.admin).await;
    w.time_out(second_admin, &report).await;
    assert_eq!(w.look(second_admin, s.admin).await.1["canLift"], true);
    let other = w.report(&w.c, s.admin).await;
    w.time_out(s.owner, &other).await;
    assert_eq!(w.look(second_admin, s.admin).await.1["canLift"], false);
    let (status, reply) = w.lift(second_admin, s.admin).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some("Only the owner can lift or replace a restriction the owner placed on an administrator")));
    assert!(list.is_channel_timed_out(&w.b, s.admin as i64).await.is_some(), "half of it was lifted");
    assert!(list.is_channel_timed_out(&w.c, s.admin as i64).await.is_some());
}
