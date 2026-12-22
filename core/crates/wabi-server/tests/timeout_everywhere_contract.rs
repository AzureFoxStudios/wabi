//! A mute stops every write in one channel; a timeout stops every write in
//! every community channel. Reading stays open, private chats are not touched,
//! and nobody restricts the owner. Made-up accounts on throwaway servers.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabi_server::socketio::create_socket_layer;
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/ai_space_server.rs"]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;
use server::Server;
use socket_client::Client;

const MUTED: &str = "You are muted in this channel";
const TIMED_OUT: &str = "You are timed out in this channel";

fn later(seconds: u64) -> u64 {
    chrono::Utc::now().timestamp() as u64 + seconds
}

/// One room of each kind people write in, all with the same members.
struct World {
    s: Server,
    other: u64,
    lobby: String,
    chat: String,
    wiki: String,
    forum: String,
    gallery: String,
    project: String,
    incidents: String,
    voice: String,
    dm: String,
    page: Value,
    thread: String,
    post: String,
    message: String,
}

impl World {
    async fn new() -> Self {
        let mut s = Server::start().await;
        s.state.set_addon_enabled("game-sync", true).await.unwrap();
        s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
        let other = s.state.wdb.create_user("other", None, "registered-test-hash").await.unwrap();
        let mut rooms = Vec::new();
        for (name, kind) in [
            ("lobby", ChannelKind::Text), ("chat", ChannelKind::Text), ("wiki", ChannelKind::Wiki),
            ("forum", ChannelKind::Forum), ("gallery", ChannelKind::Gallery), ("project", ChannelKind::Planning),
            ("incidents", ChannelKind::Incident), ("voice", ChannelKind::Voice),
        ] {
            let room = unique_room(&s, name, kind).await;
            for user in [s.member, s.bot, other, s.owner, s.admin, s.moderator] {
                s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
            }
            rooms.push(room);
        }
        let [lobby, chat, wiki, forum, gallery, project, incidents, voice] = <[String; 8]>::try_from(rooms).unwrap();
        let dm = format!("dm-user-{}-user-{}", s.member.min(s.owner), s.member.max(s.owner));
        let names = [format!("user-{}", s.member), format!("user-{}", s.owner)];
        s.state.wdb.create_dm_channel(&dm, "dm", Some(&names), s.member as i64).await.unwrap();
        let mut w = Self {
            s, other, lobby, chat, wiki, forum, gallery, project, incidents, voice, dm,
            page: json!(null), thread: String::new(), post: String::new(), message: String::new(),
        };
        let bearer = w.s.bearer(w.other);
        w.page = w.ok("POST", &format!("/wiki/{}/pages", w.wiki), &bearer, json!({"title": "Beans", "body": "Sow in May"})).await;
        let made = w.ok("POST", &format!("/forum/{}/threads", w.forum), &bearer, json!({"title": "Soup", "body": "Which?"})).await;
        w.thread = pick(&made, &["thread_id"]);
        w.post = pick(&made, &["post_id"]);
        w.message = w.s.state.wdb.send_message(&w.chat, w.other, "hello", false, &[]).await.unwrap();
        w
    }

    async fn ok(&self, method: &str, path: &str, bearer: &str, body: Value) -> Value {
        let (status, reply) = self.s.call(method, path, bearer, body).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {reply}");
        reply
    }

    /// Every kind of REST write: name, room, method, path, body.
    async fn writes(&self) -> Vec<(&'static str, &str, &'static str, String, Value)> {
        let page = pick(&self.page, &["pageId"]);
        // As they are now: an earlier round may have changed both.
        let reader = self.s.bearer(self.s.owner);
        let pages = self.ok("GET", &format!("/wiki/{}/pages", self.wiki), &reader, json!(null)).await;
        let page_time = pages["pages"].as_array().unwrap().iter().find(|row| row["pageId"] == page.as_str()).unwrap()["updatedAtMicros"].clone();
        let (_, board) = self.s.call("GET", &format!("/whiteboard/boards/channel%3A{}/document", self.chat), &reader, json!(null)).await;
        let version = board["version"].as_u64().or(board["document"]["version"].as_u64()).unwrap_or(0);
        let work = json!({"title": "Pot", "caption": "", "attachmentUrl": "/uploads/pot.png", "mimeType": "image/png", "category": "art", "isWip": false});
        vec![
            ("post a message", &self.chat, "POST", "/messages".into(), json!({"channel_id": self.chat, "content": "hi"})),
            ("create a wiki page", &self.wiki, "POST", format!("/wiki/{}/pages", self.wiki), json!({"title": "Peas", "body": "x"})),
            ("edit a wiki page", &self.wiki, "PUT", format!("/wiki/{}/pages/{page}", self.wiki), json!({"title": "Beans", "body": "Sow in June", "expectedUpdatedAtMicros": page_time})),
            ("start a thread", &self.forum, "POST", format!("/forum/{}/threads", self.forum), json!({"title": "Stew", "body": "?"})),
            ("reply in a thread", &self.forum, "POST", format!("/forum/{}/threads/{}/posts", self.forum, self.thread), json!({"body": "Bean"})),
            ("vote on a post", &self.forum, "POST", format!("/forum/{}/threads/{}/posts/{}/vote", self.forum, self.thread, self.post), json!({"direction": "up"})),
            ("add a gallery work", &self.gallery, "POST", format!("/gallery/{}/works", self.gallery), work),
            ("make an album", &self.chat, "POST", "/albums".into(), json!({"scopeType": "channel", "scopeId": self.chat, "name": "Pots"})),
            ("upload a file", &self.chat, "POST", "/upload/resumable/init".into(), json!({"fileName": "a.txt", "fileSize": 4, "mimeType": "text/plain", "channelId": self.chat})),
            ("tag a stored file with a channel", &self.chat, "POST", format!("/blobs/upload?channelId={}", self.chat), json!("bytes")),
            ("draw on the board", &self.chat, "PUT", format!("/whiteboard/boards/channel%3A{}/document", self.chat), json!({"version": version, "elements": []})),
            ("make a card", &self.project, "POST", format!("/projects/{}/tasks", self.project), json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Water", "status": "todo", "priority": "medium"})),
            ("report an incident", &self.incidents, "POST", format!("/incidents/{}", self.incidents), json!({"title": "Leak", "description": "x", "severity": "low"})),
        ]
    }

    /// `(name, what it was refused with)` for each write; None = it went through.
    async fn try_all(&self, user: u64) -> Vec<(&'static str, Option<String>)> {
        let bearer = self.s.bearer(user);
        let mut out = Vec::new();
        for (name, _, method, path, body) in self.writes().await {
            let (status, reply) = self.s.call(method, &path, &bearer, body).await;
            out.push((name, (status != StatusCode::OK).then(|| format!("{status} {reply}"))));
        }
        out
    }

    fn commits(&self) -> u64 {
        self.s.state.wdb.engine().projection_state().applied_commit_seq()
    }

    async fn time_out(&self, room: &str, user: u64) -> u64 {
        let until = later(3600);
        self.s.state.get_blacklist().await.unwrap().restrict_channel(room, user as i64, "cool off", Some(until)).await.unwrap();
        until
    }

    async fn client(&self, user: u64) -> Client {
        Client::connect(&self.s.app, &self.s.bearer(user)).await
    }
}

/// Boards, games and relayed sound are kept per process, and an ordinary room id
/// is the same in every throwaway server, so each room gets an id of its own.
async fn unique_room(s: &Server, name: &str, kind: ChannelKind) -> String {
    use wabidb::sequencer::types::{CommandCommit, EventToWrite};
    let id = format!("room-{}", uuid::Uuid::new_v4());
    let mut channel = wabidb::domain::Channel::new(&id, name, s.owner);
    channel.channel_kind = kind;
    let engine = s.state.wdb.engine();
    engine.get_or_create_stream_key(&id).await.unwrap();
    let event = EventToWrite {
        stream_id: id.clone(), event_type: "channel_created".into(), stream_kind: 6,
        record_kind: wabidb::format::record::RecordKind::Event, plaintext: serde_json::to_vec(&channel).unwrap(),
    };
    engine
        .run_command(CommandCommit {
            caller_user_id: s.owner, caller_device_id: "fixture".into(), command_name: "unique_room_fixture".into(),
            idempotency_key: None, room_owner_precondition: None, essential: true,
            response_tx: tokio::sync::oneshot::channel().0, events: vec![event],
        })
        .await
        .unwrap();
    assert_eq!(s.state.wdb.get_channel(&id).await.unwrap().unwrap().channel_kind, kind);
    id
}

fn pick(value: &Value, names: &[&str]) -> String {
    names.iter().find_map(|name| value[*name].as_str()).unwrap_or_else(|| panic!("no {names:?} in {value}")).into()
}

fn all_refused(tried: Vec<(&'static str, Option<String>)>, with: &str) {
    let wrong: Vec<_> = tried.iter().filter(|(_, refusal)| !refusal.as_ref().is_some_and(|why| why.starts_with("403") && why.contains(with))).collect();
    assert!(wrong.is_empty(), "not refused with {with:?}: {wrong:#?}");
}

fn none_refused(tried: Vec<(&'static str, Option<String>)>) {
    let wrong: Vec<_> = tried.iter().filter(|(_, refusal)| refusal.is_some()).collect();
    assert!(wrong.is_empty(), "refused: {wrong:#?}");
}

/// Each socket write, and the refusal it got (None: it went through).
async fn socket_writes(w: &World, user: u64) -> Vec<(&'static str, Option<String>)> {
    let own = w.s.state.wdb.send_message(&w.chat, user, "mine", false, &[]).await.unwrap();
    let board = format!("channel:{}", w.chat);
    let mut c = w.client(user).await;
    c.emit("join-channel", json!(w.chat)).await;
    c.emit("whiteboard:join", json!({"boardId": board})).await;
    c.event("whiteboard:joined").await;
    c.emit("game:join", json!({"channelId": w.chat})).await;
    let mut out = Vec::new();
    for (name, event, payload, refusal, success) in [
        ("send", "message", json!({"channelId": w.chat, "clientMessageId": "m1", "text": "hi"}), "message-error", "message-accepted"),
        ("edit", "edit-message", json!({"channelId": w.chat, "messageId": own, "newText": "changed"}), "edit-error", "message-edited"),
        ("react", "add-emoji-reaction", json!({"channelId": w.chat, "messageId": w.message, "emojiId": "1F44D"}), "reaction-error", "emoji-reaction-added"),
        ("thread", "create-thread", json!({"parentChannelId": w.chat, "channelId": w.chat, "messageId": w.message, "name": "side"}), "create-thread-error", "thread-created"),
        ("draw", "whiteboard:patch", json!({"boardId": board, "patch": {"op": "create", "element": {"id": "e1", "type": "rect", "x": 0, "y": 0, "width": 5, "height": 5}, "patchId": "p1"}}), "whiteboard:error", "whiteboard:ack"),
        ("play", "game:create", json!({"channelId": w.chat, "size": 9}), "game:error", "game:state"),
    ] {
        c.settle().await;
        c.events.clear();
        c.emit(event, payload).await;
        let (got, body) = c.one_of(&[refusal, success]).await;
        out.push((name, (got == refusal).then(|| body.to_string())));
    }
    out
}

/// The requests below are good ones: only a restriction refuses them.
#[tokio::test]
async fn somebody_without_a_restriction_writes_everywhere() {
    let w = World::new().await;
    none_refused(w.try_all(w.s.member).await);
    none_refused(socket_writes(&w, w.s.member).await);
}

#[tokio::test]
async fn a_mute_stops_every_write_in_its_channel_and_only_there() {
    let w = World::new().await;
    let (mdb, member) = (&w.s.state.wdb, w.s.member);
    for room in [&w.chat, &w.wiki, &w.forum, &w.gallery, &w.project, &w.incidents] {
        mdb.mute_user(room, w.s.owner, member, i64::MAX).await.unwrap();
    }
    let before = w.commits();
    let tried = w.try_all(member).await;
    all_refused(tried, MUTED);
    assert_eq!(w.commits(), before, "a refused write was stored");
    none_refused(w.try_all(w.other).await);

    let tried = socket_writes(&w, member).await;
    let wrong: Vec<_> = tried.iter().filter(|(_, refusal)| refusal.is_none()).collect();
    assert!(wrong.is_empty(), "went through over the socket while muted: {wrong:?}");
    let codes: Vec<_> = tried.iter().map(|(name, why)| (*name, why.clone().unwrap())).collect();
    assert!(codes.iter().filter(|(name, _)| *name != "draw").all(|(_, why)| why.contains(MUTED)), "{codes:#?}");
    let draw = &codes.iter().find(|(name, _)| *name == "draw").unwrap().1;
    assert!(draw.contains("RESTRICTED") && draw.contains("watch this board but cannot draw"), "{draw}");

    // Reading stays open, and another channel is not touched.
    let bearer = w.s.bearer(member);
    w.ok("GET", &format!("/messages/{}", w.chat), &bearer, json!(null)).await;
    w.ok("GET", &format!("/wiki/{}/pages", w.wiki), &bearer, json!(null)).await;
    w.ok("POST", "/messages", &bearer, json!({"channel_id": w.lobby, "content": "still here"})).await;
}

#[tokio::test]
async fn a_timeout_in_one_channel_stops_every_write_in_the_others() {
    let w = World::new().await;
    let member = w.s.member;
    let until = w.time_out(&w.lobby, member).await;
    let before = w.commits();
    all_refused(w.try_all(member).await, TIMED_OUT);
    assert_eq!(w.commits(), before, "a refused write was stored");
    none_refused(w.try_all(w.other).await);

    let tried = socket_writes(&w, member).await;
    let wrong: Vec<_> = tried.iter().filter(|(_, refusal)| refusal.is_none()).collect();
    assert!(wrong.is_empty(), "went through over the socket while timed out: {wrong:?}");
    assert!(tried[0].1.as_ref().unwrap().contains("\"timed_out\""), "{tried:#?}");
    assert!(tried.iter().find(|(name, _)| *name == "draw").unwrap().1.as_ref().unwrap().contains("RESTRICTED"), "{tried:#?}");

    // Told until when, in words and as a time an app can show.
    let bearer = w.s.bearer(member);
    let (_, reply) = w.s.call("POST", "/messages", &bearer, json!({"channel_id": w.chat, "content": "x"})).await;
    assert_eq!(reply["code"], "timed_out", "{reply}");
    let told = chrono::DateTime::parse_from_rfc3339(reply["until"].as_str().unwrap()).unwrap();
    assert_eq!(told.timestamp() as u64, until);
    let text = reply["error"].as_str().unwrap();
    assert!(text.contains(" UTC") && !text.contains("again later"), "{text}");

    // Reading and the private chat stay open.
    w.ok("GET", &format!("/messages/{}", w.chat), &bearer, json!(null)).await;
    w.ok("GET", &format!("/wiki/{}/pages", w.wiki), &bearer, json!(null)).await;
    assert!(w.s.state.get_blacklist().await.unwrap().is_channel_timed_out(&w.dm, member as i64).await.is_none());
    wabi_server::channel_access::require_participation(&w.s.state, member as i64, &w.dm).await.unwrap();

    // The end of the line is the end of the timeout, without anybody doing anything.
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.lobby, member as i64, "over", Some(1)).await.unwrap();
    none_refused(w.try_all(member).await);
}

#[tokio::test]
async fn a_timeout_line_reaches_as_far_as_its_channel_says() {
    let w = World::new().await;
    let member = w.s.member;
    let list = w.s.state.get_blacklist().await.unwrap();
    let post = |room: String| {
        let (w, bearer) = (&w, w.s.bearer(member));
        async move { w.s.call("POST", "/messages", &bearer, json!({"channel_id": room, "content": "x"})).await.0 }
    };
    // Only on the private chat: that chat, nothing else.
    w.time_out(&w.dm, member).await;
    assert_eq!(post(w.chat.clone()).await, StatusCode::OK);
    assert!(wabi_server::channel_access::require_participation(&w.s.state, member as i64, &w.dm).await.is_err());
    list.remove_channel_restriction(&w.dm, member as i64, true).await.unwrap();
    // On a channel that is gone: counts until it runs out.
    w.time_out("ch_ffffff", member).await;
    assert_eq!(post(w.chat.clone()).await, StatusCode::FORBIDDEN);
    list.remove_channel_restriction("ch_ffffff", member as i64, true).await.unwrap();
    // Two lines: the longer one is what counts and what is told.
    list.restrict_channel(&w.lobby, member as i64, "short", Some(later(60))).await.unwrap();
    list.restrict_channel(&w.wiki, member as i64, "long", Some(later(7200))).await.unwrap();
    let (_, reply) = w.s.call("POST", "/messages", &w.s.bearer(member), json!({"channel_id": w.lobby, "content": "x"})).await;
    let told = chrono::DateTime::parse_from_rfc3339(reply["until"].as_str().unwrap()).unwrap().timestamp() as u64;
    assert!(told > later(7000), "{reply}");
    // A restart reads the same lines.
    list.reload().await.unwrap();
    assert_eq!(post(w.chat.clone()).await, StatusCode::FORBIDDEN);
    list.remove_channel_restriction(&w.wiki, member as i64, true).await.unwrap();
    assert_eq!(post(w.chat.clone()).await, StatusCode::FORBIDDEN);
    list.remove_channel_restriction(&w.lobby, member as i64, true).await.unwrap();
    assert_eq!(post(w.chat.clone()).await, StatusCode::OK);
}

#[tokio::test]
async fn staff_are_stopped_by_a_timeout_and_the_owner_never_is() {
    let w = World::new().await;
    for user in [w.s.moderator, w.s.owner] {
        w.time_out(&w.lobby, user).await;
    }
    for room in [&w.chat, &w.wiki, &w.forum, &w.gallery, &w.project, &w.incidents] {
        w.s.state.wdb.mute_user(room, w.s.admin, w.s.owner, i64::MAX).await.unwrap();
    }
    all_refused(w.try_all(w.s.moderator).await, TIMED_OUT);
    none_refused(w.try_all(w.s.owner).await);
    let tried = socket_writes(&w, w.s.owner).await;
    assert!(tried.iter().all(|(_, refusal)| refusal.is_none()), "the owner was stopped: {tried:#?}");
}

#[tokio::test]
async fn a_timed_out_moderator_does_not_post_in_an_announcement_channel() {
    let w = World::new().await;
    let news = w.s.room("news", ChannelKind::Announcement).await;
    w.s.state.wdb.add_channel_member(&news, w.s.moderator, MemberRole::Member).await.unwrap();
    let bearer = w.s.bearer(w.s.moderator);
    let post = json!({"channel_id": news, "content": "news"});
    w.ok("POST", "/messages", &bearer, post.clone()).await;
    w.time_out(&w.lobby, w.s.moderator).await;
    let (status, reply) = w.s.call("POST", "/messages", &bearer, post).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(reply["error"].as_str().unwrap().contains(TIMED_OUT), "{reply}");
}

#[tokio::test]
async fn a_restricted_bot_posts_nowhere_and_nobody_else_is_told_why() {
    let w = World::new().await;
    // Asked by a member, so the trigger rule is met.
    let asked = |text: &'static str| {
        let w = &w;
        async move { w.s.state.wdb.send_message(&w.chat, w.other, text, false, &[]).await.unwrap() }
    };
    let first = asked("@helper-bot hello").await;
    let post = |reply_to: String| json!({"channel_id": w.chat, "content": "answer", "reply_to": reply_to});
    let (status, reply) = w.s.call("POST", "/bot/send-message", &w.s.bot_key, post(first)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    w.time_out(&w.lobby, w.s.bot).await;
    let (status, reply) = w.s.call("POST", "/bot/send-message", &w.s.bot_key, post(asked("@helper-bot again").await)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{reply}");
    assert!(reply["error"].as_str().unwrap().contains("timed out in this channel"), "{reply}");

    // A member who picks that bot for a Project run is not told that somebody is timed out.
    let run = json!({"operationId": uuid::Uuid::new_v4().to_string(), "botUserId": w.s.bot, "mode": "chat", "prompt": "Plan the garden", "providerConsent": true});
    let (status, reply) = w.s.call("POST", &format!("/projects/{}/runs", w.project), &w.s.bearer(w.other), run).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{reply}");
    let text = reply.to_string().to_lowercase();
    assert!(!text.contains("timed") && !text.contains("muted") && !text.contains("until"), "{reply}");
}
