//! What a project's Discussion shows of its forum, wiki and gallery: the same
//! posts, pages and pictures a caller finds on those pages, and nothing else.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use axum::http::StatusCode;
use room_news_server::Server;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const TEN: usize = 10;

async fn news(s: &Server, user: u64, room: &str) -> Value {
    s.ok(user, "GET", &format!("/projects/{room}/news"), json!(null)).await
}

/// People by their sign-in, bots by their own kind of key.
async fn keys(s: &Server) -> Vec<(u64, String)> {
    let mut keys: Vec<_> = [s.owner, s.admin, s.moderator, s.holder, s.member, s.guest].map(|user| (user, s.bearer(user))).into();
    for bot in [s.bot, s.ai] {
        keys.push((bot, format!("Bot {}", s.state.bot_registry.rotate(bot).await.unwrap().unwrap())));
    }
    keys
}

async fn get(s: &Server, key: &str, path: &str) -> Value {
    let (status, answer) = s.call_with(key, "GET", path, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{path}: {answer}");
    answer
}

fn ids(list: &Value, key: &str) -> BTreeSet<String> {
    list.as_array().unwrap_or_else(|| panic!("{list}")).iter().map(|one| one[key].as_str().unwrap_or_else(|| panic!("{one}")).to_owned()).collect()
}

/// What this account finds on the three pages themselves.
async fn on_the_pages(s: &Server, key: &str, room: &str) -> [BTreeSet<String>; 3] {
    let threads = get(s, key, &format!("/forum/{room}/threads")).await;
    let pages = get(s, key, &format!("/wiki/{room}/pages")).await;
    let albums = get(s, key, &format!("/albums?scope_type=channel&scope_id={room}")).await;
    let mut pictures = BTreeSet::new();
    for album in ids(&albums["albums"], "id") {
        let items = get(s, key, &format!("/albums/{album}/items")).await;
        pictures.extend(ids(&items["items"], "id").into_iter().map(|item| format!("album-{album}-item-{item}")));
    }
    [ids(&threads["threads"], "thread_id"), ids(&pages["pages"], "pageId"), pictures]
}

async fn in_the_discussion(s: &Server, key: &str, room: &str) -> [BTreeSet<String>; 3] {
    let seen = get(s, key, &format!("/projects/{room}/news")).await;
    [ids(&seen["posts"], "threadId"), ids(&seen["pages"], "pageId"), ids(&seen["pictures"], "id")]
}

async fn thread(s: &Server, user: u64, room: &str, title: &str, body: &str) -> String {
    let made = s.ok(user, "POST", &format!("/forum/{room}/threads"), json!({"title": title, "body": body})).await;
    made["thread_id"].as_str().unwrap().to_owned()
}

async fn answer(s: &Server, user: u64, room: &str, thread: &str, body: &str) -> String {
    let made = s.ok(user, "POST", &format!("/forum/{room}/threads/{thread}/posts"), json!({"body": body})).await;
    made["post_id"].as_str().unwrap().to_owned()
}

/// Saves a page as an editor does: on top of what is there now.
async fn save(s: &Server, user: u64, room: &str, page: &str, title: &str, body: &str) {
    let path = format!("/wiki/{room}/pages/{page}");
    let now = s.ok(user, "GET", &path, json!(null)).await;
    let at = now["updatedAtMicros"].as_i64().or(now["page"]["updatedAtMicros"].as_i64()).unwrap_or_else(|| panic!("{now}"));
    s.ok(user, "PUT", &path, json!({"title": title, "body": body, "expectedUpdatedAtMicros": at})).await;
}

async fn picture(s: &Server, user: u64, album: &str, name: &str) -> String {
    s.state.wdb.add_item(album, &format!("/uploads/{name}"), name, None, Some(TEN as i64), Some("image/png"), user).await.unwrap()
}

async fn filled(s: &Server, name: &str) -> (String, String, String, String) {
    let room = s.room(name, ChannelKind::Planning).await;
    for user in [s.admin, s.moderator] {
        s.join(&room, user).await;
    }
    let post = thread(s, s.member, &room, &format!("{name} opening"), "Doors at ten").await;
    let page = s.state.wdb.create_wiki_page(&room, &format!("{name} plan"), "Hang the pictures", s.member, "", "", 0).await.unwrap();
    let album = s.state.wdb.create_album("channel", &room, "Set-up", s.member).await.unwrap();
    picture(s, s.member, &album, "wall.png").await;
    (room, post, page, album)
}

#[tokio::test]
async fn everybody_gets_what_they_find_on_the_pages_themselves_and_nothing_more() {
    let s = Server::start().await;
    let (room, ..) = filled(&s, "Gallery").await;
    let (other, ..) = filled(&s, "Budget").await;
    let everybody = keys(&s).await;
    for (user, key) in &everybody {
        for room in [&room, &other] {
            let seen = in_the_discussion(&s, key, room).await;
            assert_eq!(seen, on_the_pages(&s, key, room).await, "account {user}");
            assert!(seen.iter().all(|list| list.len() == 1), "{seen:?}");
        }
    }
    // The other room needs a role from now on: only its holder and the staff get anything.
    s.save_roles(json!({ other.as_str(): s.kiwi })).await;
    for (user, key) in &everybody {
        let (status, body) = s.call_with(key, "GET", &format!("/projects/{other}/news"), json!(null)).await;
        let (page, _) = s.call_with(key, "GET", &format!("/forum/{other}/threads"), json!(null)).await;
        assert_eq!(status, page, "account {user}");
        if [s.member, s.guest, s.bot, s.ai].contains(user) {
            assert_eq!(status, StatusCode::FORBIDDEN, "account {user}");
        }
        assert_eq!(status == StatusCode::OK, body.to_string().contains("Budget"), "account {user}: {body}");
        // And the first room says nothing about it.
        assert!(!get(&s, key, &format!("/projects/{room}/news")).await.to_string().contains("Budget"));
    }
    let nobody = s.call_with("", "GET", &format!("/projects/{room}/news"), json!(null)).await;
    assert_eq!(nobody.0, StatusCode::UNAUTHORIZED);
    let stranger = s.state.wdb.create_user("stranger", None, "registered-test-hash").await.unwrap();
    let hall = s.state.wdb.create_channel("Closed", ChannelKind::Planning, s.owner, true).await.unwrap();
    let there = s.call(stranger, "GET", &format!("/projects/{hall}/news"), json!(null)).await;
    assert!(!there.0.is_success(), "{there:?}");
    let chat = s.room("Only a chat", ChannelKind::Text).await;
    assert_eq!(s.call(s.member, "GET", &format!("/projects/{chat}/news"), json!(null)).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn what_people_wrote_among_themselves_stays_hidden_from_bots() {
    let s = Server::start().await;
    let (room, post, page, album) = filled(&s, "Garden").await;
    let keys = keys(&s).await;
    let key = |user: u64| keys.iter().find(|(other, _)| *other == user).unwrap().1.as_str();
    s.human(&room).await;
    answer(&s, s.member, &room, &post, "only for people").await;
    for bot in [s.bot, s.ai] {
        let (status, body) = s.call_with(key(bot), "GET", &format!("/projects/{room}/news"), json!(null)).await;
        assert!(!status.is_success() && !body.to_string().contains("Garden opening"), "{status} {body}");
    }
    s.ok(s.owner, "PUT", &format!("/server-center/ai-spaces/{room}"), json!({"mode": "ai"})).await;
    for bot in [s.bot, s.ai] {
        let seen = get(&s, key(bot), &format!("/projects/{room}/news")).await;
        assert_eq!((&seen["posts"], &seen["pages"], &seen["pictures"]), (&json!([]), &json!([]), &json!([])), "{seen}");
    }
    let old = in_the_discussion(&s, key(s.member), &room).await;
    assert_eq!(old, [[post.clone()].into(), [page].into(), old[2].clone()], "people keep everything");
    let new = thread(&s, s.member, &room, "For everybody", "Hello").await;
    // An answer from now on does not carry the older post along with it.
    answer(&s, s.member, &room, &post, "a late answer").await;
    picture(&s, s.member, &album, "late.png").await;
    let seen = in_the_discussion(&s, key(s.bot), &room).await;
    assert_eq!((&seen[0], seen[1].len(), seen[2].len()), (&BTreeSet::from([new]), 0, 1));
    assert_eq!(seen[0], on_the_pages(&s, key(s.bot), &room).await[0], "as in the forum; old pages and pictures it can still look up there, but they are no news");
}

#[tokio::test]
async fn a_post_tells_its_votes_its_answers_and_whether_it_is_solved() {
    let s = Server::start().await;
    let (room, post, ..) = filled(&s, "Opening").await;
    let own = |seen: Value| seen["posts"][0].clone();
    let fresh = own(news(&s, s.guest, &room).await);
    assert_eq!(fresh["title"], "Opening opening");
    assert_eq!(fresh["lines"], json!(["Doors at ten"]));
    assert_eq!((&fresh["votesUp"], &fresh["votesDown"], &fresh["replies"], &fresh["solved"]), (&json!(0), &json!(0), &json!(0), &json!(false)));
    assert_eq!((&fresh["editedAtMicros"], &fresh["lastReplyAtMicros"], &fresh["repliers"]), (&json!(null), &json!(null), &json!([])));

    let votes = format!("/forum/{room}/threads/{post}/posts/{post}/vote");
    for (user, way) in [(s.owner, "up"), (s.admin, "up"), (s.moderator, "up"), (s.holder, "down")] {
        s.ok(user, "POST", &votes, json!({"direction": way})).await;
    }
    let mut answers = Vec::new();
    for user in [s.owner, s.admin, s.moderator, s.holder, s.holder] {
        answers.push(answer(&s, user, &room, &post, "Then we need a second key").await);
    }
    s.ok(s.member, "POST", &format!("/forum/{room}/threads/{post}/posts/{}/solution", answers[1]), json!({})).await;
    let seen = news(&s, s.guest, &room).await;
    let named = &seen["people"];
    for (id, name) in [(s.member, "member"), (s.holder, "holder"), (s.moderator, "moderator")] {
        assert!(named.as_array().unwrap().contains(&json!({"id": id, "name": name, "isBot": false})), "a guest reads names here: {named}");
    }
    let busy = own(seen);
    let page = s.ok(s.guest, "GET", &format!("/forum/{room}/threads"), json!(null)).await["threads"][0].clone();
    assert_eq!((&busy["votesUp"], &busy["votesDown"]), (&page["votes_up"], &page["votes_down"]));
    assert_eq!((&busy["votesUp"], &busy["votesDown"], &busy["replies"], &busy["solved"]), (&json!(3), &json!(1), &json!(5), &json!(true)));
    assert_eq!(busy["repliers"], json!([s.holder, s.moderator, s.admin]), "whoever answered last comes first, and once");
    assert!(busy["lastReplyAtMicros"].as_i64() > busy["createdAtMicros"].as_i64());

    // Taken back, in the order people do it.
    for gone in &answers[1..] {
        s.ok(s.owner, "DELETE", &format!("/forum/{room}/threads/{post}/posts/{gone}"), json!(null)).await;
    }
    let less = own(news(&s, s.guest, &room).await);
    assert_eq!((&less["replies"], &less["solved"], &less["repliers"]), (&json!(1), &json!(false), &json!([s.owner])));
    s.ok(s.member, "PUT", &format!("/forum/{room}/threads/{post}/posts/{post}"), json!({"title": "Opening", "body": "It is ||a surprise||"})).await;
    let edited = own(news(&s, s.guest, &room).await);
    assert_eq!((&edited["title"], &edited["lines"]), (&json!("Opening"), &json!(["It is •••"])));
    assert!(edited["editedAtMicros"].as_i64() > edited["lastReplyAtMicros"].as_i64());
    s.ok(s.member, "DELETE", &format!("/forum/{room}/threads/{post}/posts/{post}"), json!(null)).await;
    assert_eq!(news(&s, s.guest, &room).await["posts"], json!([]));
}

#[tokio::test]
async fn many_saves_of_a_page_are_one_piece_of_work_and_moving_it_is_none() {
    let s = Server::start().await;
    let (room, _, page, _) = filled(&s, "House").await;
    let own = |seen: Value| seen["pages"][0].clone();
    let fresh = own(news(&s, s.member, &room).await);
    assert_eq!((&fresh["edits"], &fresh["editedAtMicros"], &fresh["editors"]), (&json!(0), &json!(null), &json!(null)));
    s.state.wdb.update_wiki_page(&room, &page, "House plan", "Hang the pictures", s.owner, "", "", 7).await.unwrap();
    assert_eq!(own(news(&s, s.member, &room).await), fresh, "the list was put in another order");

    let mut text = "Hang the pictures".to_owned();
    for turn in 0..TEN {
        text += &format!("\nCaption {turn}");
        save(&s, if turn == 9 { s.holder } else { s.member }, &room, &page, "House plan", &text).await;
    }
    let seen = news(&s, s.guest, &room).await;
    assert_eq!(seen["pages"].as_array().unwrap().len(), 1);
    let worked = own(seen);
    assert_eq!((&worked["edits"], &worked["editors"], &worked["lines"]), (&json!(TEN), &json!([s.holder, s.member]), &json!(["Caption 9"])));
    assert!(worked["editedAtMicros"].as_i64() > worked["createdAtMicros"].as_i64());
    // Who made it stays who made it.
    assert_eq!(worked["authorUserId"], json!(s.member));

    s.state.wdb.delete_wiki_page(&room, &page, s.member).await.unwrap();
    assert_eq!(news(&s, s.member, &room).await["pages"], json!([]));
}

#[tokio::test]
async fn a_picture_tells_its_comments_and_that_it_is_covered() {
    let s = Server::start().await;
    let (room, _, _, album) = filled(&s, "Shots").await;
    let second = picture(&s, s.holder, &album, "ending.png").await;
    s.ok(s.holder, "PUT", &format!("/albums/{album}/items/{second}/spoiler"), json!({"spoiler": true})).await;
    let work = format!("album-{album}-item-{second}");
    let mut said = Vec::new();
    for turn in 0..7 {
        let body = json!({"comment": "The horizon tilts", "xPercent": 10.0 * f64::from(turn), "yPercent": 50.0});
        said.push(s.ok(s.member, "POST", &format!("/gallery/{room}/works/{work}/feedback"), body).await);
    }
    let seen = news(&s, s.guest, &room).await;
    assert!(!seen.to_string().contains("horizon"), "what was said about a picture stays with it");
    let shot = seen["pictures"][0].clone();
    assert_eq!((&shot["id"], &shot["spoiler"], &shot["comments"], &shot["byUserId"]), (&json!(work), &json!(true), &json!(7), &json!(s.holder)));
    assert_eq!(shot["pins"], json!([[60.0, 50.0], [50.0, 50.0], [40.0, 50.0], [30.0, 50.0], [20.0, 50.0]]), "the newest five");
    assert_eq!((&seen["pictures"][1]["spoiler"], &seen["pictures"][1]["comments"]), (&json!(false), &json!(0)));

    let feedback = said[0]["feedback_id"].as_str().or(said[0]["feedbackId"].as_str()).unwrap_or_else(|| panic!("{}", said[0])).to_owned();
    s.ok(s.member, "DELETE", &format!("/gallery/{room}/works/{work}/feedback/{feedback}"), json!(null)).await;
    assert_eq!(news(&s, s.guest, &room).await["pictures"][0]["comments"], json!(6));
    s.state.wdb.delete_item(&album, &second, s.holder).await.unwrap();
    assert_eq!(news(&s, s.guest, &room).await["pictures"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn only_what_was_asked_for_is_read() {
    let s = Server::start().await;
    let (room, ..) = filled(&s, "Yard").await;
    let has = |seen: &Value| ["posts", "pages", "pictures"].map(|key| seen.get(key).is_some());
    for (kinds, expected) in [("forum", [true, false, false]), ("wiki,gallery", [false, true, true]), ("nothing", [false; 3])] {
        let seen = s.ok(s.member, "GET", &format!("/projects/{room}/news?kinds={kinds}"), json!(null)).await;
        assert_eq!(has(&seen), expected, "{kinds}");
        assert!(seen["nowMicros"].as_i64().unwrap() > 1_700_000_000_000_000);
    }
    assert_eq!(has(&news(&s, s.member, &room).await), [true; 3]);
}
