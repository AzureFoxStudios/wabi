//! Who put an item in an album is remembered, and may take it out again or
//! cover it as a spoiler.
//! Nobody else gains anything by it, and the file itself is left alone. All
//! accounts, rooms and files are made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use private_chat_server::Server;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, upload_registry::UploadKind, upload_uses::upload_in_use_elsewhere};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
    projections::album_items::{encode_key, encode_record, AlbumItemsProjection},
};

/// Anna uploads, Ben adds her picture to the album of the owner.
struct Album {
    server: Server,
    room: String,
    id: String,
}

impl Album {
    async fn start(kind: ChannelKind) -> Self {
        let server = Server::start().await;
        let room = server.state.wdb.create_channel("pictures", kind, server.owner, false).await.unwrap();
        for user in [server.owner, server.admin, server.anna, server.ben, server.outsider, server.guest, server.bot] {
            server.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        }
        let id = server.state.wdb.create_album("channel", &room, "album", server.owner).await.unwrap();
        for (file, uploader) in [("anna.png", server.anna), ("ben.png", server.ben), ("guest.png", server.guest)] {
            server.state.upload_registry
                .record(file, file, Some(room.clone()), Some(uploader as i64), UploadKind::Attachment, 10)
                .await
                .unwrap();
        }
        Self { server, room, id }
    }

    fn items(&self) -> String {
        format!("/albums/{}/items", self.id)
    }

    async fn add(&self, who: u64, file: &str) -> Value {
        let body = json!({"attachmentUrl": format!("/uploads/{file}"), "attachmentName": file});
        let (status, answer) = self.server.call("POST", &self.items(), who, body).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["item"].clone()
    }

    async fn added(&self, who: u64, file: &str) -> String {
        self.add(who, file).await["id"].as_str().unwrap().to_owned()
    }

    async fn take_out(&self, who: u64, item: &str) -> (StatusCode, Value) {
        self.server.call("DELETE", &format!("{}/{item}", self.items()), who, Value::Null).await
    }

    /// Refused, with nothing written.
    async fn refused(&self, who: u64, item: &str) -> (StatusCode, Value) {
        let seq = || self.server.state.wdb.engine().projection_state().applied_commit_seq();
        let before = seq();
        let answer = self.take_out(who, item).await;
        assert!(answer.0.is_client_error(), "{answer:?}");
        assert_eq!(seq(), before, "a refusal wrote something");
        assert!(self.listed().await.contains(&item.to_owned()));
        answer
    }

    async fn listed(&self) -> Vec<String> {
        self.server.state.wdb.list_items(&self.id).await.unwrap().into_iter().map(|item| item.item_id).collect()
    }
}

#[tokio::test]
async fn an_album_item_records_who_added_it_and_keeps_it_when_removed() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    assert_eq!(server.state.wdb.list_items(&album.id).await.unwrap()[0].added_by_user_id, Some(server.ben));
    // Somebody else takes it out: it still says who added it, not who removed it.
    assert_eq!(album.take_out(server.owner, &item).await.0, StatusCode::NO_CONTENT);
    let again = album.server.after_a_crash().await;
    for state in [&server.state, &again.state] {
        let kept = AlbumItemsProjection::list_items(&state.wdb.engine().projection_state(), &album.id, true).unwrap();
        assert_eq!(kept.len(), 1);
        assert!(kept[0].is_deleted);
        assert_eq!(kept[0].added_by_user_id, Some(server.ben));
    }
}

#[tokio::test]
async fn who_added_somebody_elses_picture_can_take_it_out_again() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let answer = album.add(server.ben, "anna.png").await;
    assert_eq!((&answer["added_by"], &answer["uploaded_by"]), (&json!(server.ben), &json!(server.anna)));
    let item = answer["id"].as_str().unwrap();

    // A third member, a guest and a bot get what they got before.
    for who in [server.outsider, server.guest, server.bot] {
        let (status, body) = album.refused(who, item).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "Only the author or a moderator of higher rank can change this content");
    }
    assert_eq!(album.take_out(server.ben, item).await.0, StatusCode::NO_CONTENT);
    assert!(album.listed().await.is_empty());
    assert_eq!(album.take_out(server.ben, item).await.0, StatusCode::NOT_FOUND, "taking it out twice");

    // Who uploaded the file and the album's owner keep their right.
    for who in [server.anna, server.owner] {
        let item = album.added(server.ben, "anna.png").await;
        assert_eq!(album.take_out(who, &item).await.0, StatusCode::NO_CONTENT);
    }
    // Having added one item gives nothing on another.
    let theirs = album.added(server.outsider, "anna.png").await;
    album.added(server.ben, "anna.png").await;
    album.refused(server.ben, &theirs).await;
}

impl Album {
    async fn cover(&self, who: u64, item: &str, spoiler: bool) -> (StatusCode, Value) {
        self.server.call("PUT", &format!("{}/{item}/spoiler", self.items()), who, json!({"spoiler": spoiler})).await
    }

    fn written(&self) -> u64 {
        self.server.state.wdb.engine().projection_state().applied_commit_seq()
    }
}

#[tokio::test]
async fn one_picture_can_be_a_spoiler_and_everybody_is_told() {
    let album = Album::start(ChannelKind::Planning).await;
    let server = &album.server;
    let body = json!({"attachmentUrl": "/uploads/anna.png", "attachmentName": "the ending", "caption": "who did it", "spoiler": true});
    let (status, answer) = server.call("POST", &album.items(), server.ben, body).await;
    assert_eq!((status, &answer["item"]["spoiler"]), (StatusCode::OK, &json!(true)), "{answer}");
    let plain = album.add(server.anna, "anna.png").await;
    assert_eq!(plain["spoiler"], false, "nothing is a spoiler unless somebody says so");
    let later = plain["id"].as_str().unwrap();

    // Marked afterwards: nothing else about the picture changes, its place included.
    let (status, answer) = album.cover(server.anna, later, true).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let mut expected = plain.clone();
    expected["spoiler"] = json!(true);
    assert_eq!(answer["item"], expected);
    let written = album.written();
    assert_eq!(album.cover(server.anna, later, true).await.0, StatusCode::OK);
    assert_eq!(album.written(), written, "covered already: nothing to store");

    let again = server.after_a_crash().await;
    for server in [server, &again] {
        // In the list, and in the previews of the list of albums.
        for (path, at) in [(album.items(), "/items"), (format!("/albums?scopeType=channel&scopeId={}", album.room), "/albums/0/preview_items")] {
            let (_, listed) = server.get(&path, server.guest).await;
            let marks: Vec<_> = listed.pointer(at).unwrap().as_array().unwrap().iter().map(|item| item["spoiler"].clone()).collect();
            assert_eq!(marks, [json!(true), json!(true)], "{listed}");
        }
    }
    assert_eq!(album.cover(server.anna, later, false).await.1["item"], plain);
    // Arranging stores the items again: the mark stays on the right one.
    let ids: Vec<String> = album.listed().await.into_iter().rev().collect();
    let (status, arranged) = album.arrange(server.owner, &ids).await;
    assert_eq!(status, StatusCode::OK, "{arranged}");
    let marks: Vec<_> = arranged["items"].as_array().unwrap().iter().map(|item| item["spoiler"].clone()).collect();
    assert_eq!(marks, [json!(false), json!(true)]);
}

/// The same people as for taking it out: it hides somebody's picture, or shows it.
#[tokio::test]
async fn who_may_take_a_picture_out_may_cover_it_and_nobody_else() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    let before = album.written();
    for who in [server.outsider, server.guest, server.bot] {
        assert_eq!(album.cover(who, &item, true).await.0, StatusCode::FORBIDDEN);
    }
    assert_eq!(album.written(), before, "a refusal wrote something");
    for (spoiler, who) in [(true, server.ben), (false, server.anna), (true, server.owner), (false, server.admin)] {
        let (status, answer) = album.cover(who, &item, spoiler).await;
        assert_eq!((status, &answer["item"]["spoiler"]), (StatusCode::OK, &json!(spoiler)), "{answer}");
        assert_eq!(answer["item"]["added_by"], json!(server.ben), "it still says who added it");
    }
    // Staff do not reach what the owner uploaded, whoever added it.
    server.state.upload_registry
        .record("owner.png", "owner.png", None, Some(server.owner as i64), UploadKind::Attachment, 10).await.unwrap();
    let owners = album.added(server.ben, "owner.png").await;
    assert_eq!(album.cover(server.admin, &owners, true).await.0, StatusCode::FORBIDDEN);
    // What is not there, or not any more.
    assert_eq!(album.cover(server.ben, "item_ffffff", true).await.0, StatusCode::NOT_FOUND);
    assert_eq!(album.take_out(server.ben, &item).await.0, StatusCode::NO_CONTENT);
    assert_eq!(album.cover(server.ben, &item, true).await.0, StatusCode::NOT_FOUND);
    assert!(!album.listed().await.contains(&item), "covering brought it back");
}

impl Album {
    async fn reword(&self, who: u64, item: &str, name: &str, caption: Value) -> (StatusCode, Value) {
        self.server.call("PUT", &format!("{}/{item}/words", self.items()), who, json!({"attachmentName": name, "caption": caption})).await
    }

    async fn reword_refused(&self, who: u64, item: &str) -> StatusCode {
        let (before, listed) = (self.written(), self.server.get(&self.items(), self.server.owner).await);
        let (status, body) = self.reword(who, item, "not theirs", json!("to say")).await;
        assert!(status.is_client_error(), "user {who}: {body}");
        assert_eq!((self.written(), self.server.get(&self.items(), self.server.owner).await), (before, listed), "a refusal wrote something");
        status
    }
}

/// Name and caption change, and nothing else about the item does.
#[tokio::test]
async fn who_added_an_item_changes_its_words_and_only_those() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let (first, second) = (album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await);
    assert_eq!(album.cover(server.ben, &second, true).await.0, StatusCode::OK);
    let (status, arranged) = album.arrange(server.owner, &[second.clone(), first.clone()]).await;
    assert_eq!(status, StatusCode::OK, "{arranged}");
    let mut expected = arranged["items"][0].clone();
    assert_eq!((&expected["id"], &expected["spoiler"]), (&json!(second), &json!(true)));

    let (status, answer) = album.reword(server.ben, &second, "  The hill  ", json!(" by night, /uploads/anna.png?lk=0 \n")).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    expected["attachment_name"] = json!("The hill");
    expected["caption"] = json!("by night, /uploads/anna.png");
    assert_eq!(answer["item"], expected);
    let written = album.written();
    assert_eq!(album.reword(server.ben, &second, "The hill", json!("by night, /uploads/anna.png")).await.0, StatusCode::OK);
    assert_eq!(album.written(), written, "the same words: nothing to store");

    let again = server.after_a_crash().await;
    for server in [server, &again] {
        let (_, listed) = server.get(&album.items(), server.outsider).await;
        assert_eq!(listed["items"], json!([expected, arranged["items"][1]]));
    }
    // An empty caption is none; a name there has to be.
    assert_eq!(album.reword(server.ben, &second, "The hill", json!("  ")).await.1["item"]["caption"], Value::Null);
    let written = album.written();
    assert_eq!(album.reword(server.ben, &second, "   ", json!("x")).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(album.written(), written);
}

/// Narrower than taking it out or covering it: nobody rewrites somebody else's words.
#[tokio::test]
async fn nobody_else_changes_the_words_of_an_item() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    // The album's owner, staff, who uploaded the file, a member, a guest and a bot.
    for who in [server.owner, server.admin, server.anna, server.outsider, server.guest, server.bot] {
        assert_eq!(album.reword_refused(who, &item).await, StatusCode::FORBIDDEN, "user {who}");
    }
    // Stored before the adder was recorded: who uploaded the file wrote it.
    album.make_old(&item);
    for who in [server.owner, server.admin, server.ben, server.outsider] {
        assert_eq!(album.reword_refused(who, &item).await, StatusCode::FORBIDDEN, "user {who}");
    }
    let (status, answer) = album.reword(server.anna, &item, "Mine", Value::Null).await;
    assert_eq!((status, &answer["item"]["attachment_name"]), (StatusCode::OK, &json!("Mine")), "{answer}");
    assert!(answer["item"].get("added_by").is_none(), "it still names nobody");
    // Nobody knows whose file it is: then the words are nobody's to change.
    let unknown = album.added(server.ben, "from-elsewhere.png").await;
    album.make_old(&unknown);
    for who in [server.owner, server.ben] {
        assert_eq!(album.reword_refused(who, &unknown).await, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn an_item_that_is_not_there_gets_no_words() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    assert_eq!(album.take_out(server.ben, &item).await.0, StatusCode::NO_CONTENT);
    for id in ["item_ffffff", item.as_str()] {
        assert_eq!(album.reword_refused(server.ben, id).await, StatusCode::NOT_FOUND);
    }
    assert!(album.listed().await.is_empty(), "new words brought it back");
    // Somebody who may not write here any more.
    let item = album.added(server.ben, "anna.png").await;
    server.restrict(&album.room, server.ben).await;
    album.reword_refused(server.ben, &item).await;
}

/// Adding does not lift staff over the rank rule, nor lower them under it.
#[tokio::test]
async fn staff_are_still_measured_against_the_uploader() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    server.state.upload_registry
        .record("owner.png", "owner.png", None, Some(server.owner as i64), UploadKind::Attachment, 10).await.unwrap();
    let owners = album.added(server.ben, "owner.png").await;
    album.refused(server.admin, &owners).await;
    let own = album.added(server.admin, "owner.png").await;
    assert_eq!(album.take_out(server.admin, &own).await.0, StatusCode::NO_CONTENT);
    let members = album.added(server.ben, "anna.png").await;
    assert_eq!(album.take_out(server.admin, &members).await.0, StatusCode::NO_CONTENT);
}

/// Stored before the adder was recorded: no `added_by`, and the old rule.
#[tokio::test]
async fn an_older_item_names_nobody_and_keeps_the_old_rule() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    let state = server.state.wdb.engine().projection_state();
    let mut old = AlbumItemsProjection::get_item(&state, &album.id, &item).unwrap().unwrap();
    old.added_by_user_id = None;
    state.insert("album_items", encode_key(&album.id, &item), encode_record(&old), state.applied_commit_seq());

    let (_, listed) = server.get(&album.items(), server.ben).await;
    assert!(listed["items"][0].get("added_by").is_none(), "{listed}");
    assert_eq!(listed["items"][0]["uploaded_by"], server.anna);
    album.refused(server.ben, &item).await;
    assert_eq!(album.take_out(server.anna, &item).await.0, StatusCode::NO_CONTENT);
}

/// Each of these is stopped with the same words on an item they added as on
/// one whose file they uploaded, which was theirs to remove all along.
#[tokio::test]
async fn who_may_not_write_here_may_not_take_out_what_they_added_either() {
    for reason in ["left", "timeout", "channel ban", "server ban", "mute"] {
        let album = Album::start(ChannelKind::Gallery).await;
        let server = &album.server;
        for (who, file) in [(server.ben, "ben.png"), (server.guest, "guest.png")] {
            let added = album.added(who, "anna.png").await;
            let uploaded = album.added(server.owner, file).await;
            let lists = server.state.get_blacklist().await.unwrap();
            match reason {
                "left" => server.state.wdb.remove_channel_member(&album.room, who).await.unwrap(),
                "timeout" => server.restrict(&album.room, who).await,
                "channel ban" => lists.restrict_channel(&album.room, who as i64, "ban", None).await.unwrap(),
                "server ban" => lists.add_user(who as i64, "test", None).await.unwrap(),
                _ => server.state.wdb.mute_user(&album.room, server.owner, who, chrono::Utc::now().timestamp_micros() + 600_000_000).await.unwrap(),
            }
            let refusal = album.refused(who, &added).await;
            assert_eq!(refusal, album.refused(who, &uploaded).await, "{reason}, user {who}");
            assert_ne!(refusal.0, StatusCode::BAD_REQUEST, "{refusal:?}");
        }
    }
}

/// A guest who may write takes out what they added, like anybody.
#[tokio::test]
async fn a_guest_and_a_bot_take_out_only_what_they_added() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let members = album.added(server.ben, "anna.png").await;
    for who in [server.guest, server.bot] {
        let item = album.added(who, "anna.png").await;
        album.refused(who, &members).await;
        assert_eq!(album.take_out(who, &item).await.0, StatusCode::NO_CONTENT);
    }
    // Inside the limits for bots: the add used up this minute's one write.
    let policy = json!({"auth_policy": {"mode": "open", "allowGuest": true}, "bot_surface_limits": {"forumWaitAfter": 10, "writesPerMinutePerRoom": 1}});
    server.state.bot_write_budget.pass_a_minute_for_tests();
    std::fs::write(server.file("admin_policies.json"), policy.to_string()).unwrap();
    let item = album.added(server.bot, "anna.png").await;
    assert_eq!(album.refused(server.bot, &item).await.0, StatusCode::TOO_MANY_REQUESTS);
    server.state.bot_write_budget.pass_a_minute_for_tests();
    assert_eq!(album.take_out(server.bot, &item).await.0, StatusCode::NO_CONTENT);
}

/// In a private chat a bot also needs the switch of the people in it.
#[tokio::test]
async fn a_bot_needs_the_switch_of_a_private_chat_to_take_its_item_out() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.bot).await;
    let id = server.state.wdb.create_album("dm", &dm, "album", server.anna).await.unwrap();
    let album = Album { server, room: dm, id };
    let (bot, anna) = (album.server.bot, album.server.anna);
    let switch = format!("/conversation-bot-workspace/{}", album.room);
    let allow = |allowed: bool| album.server.call("PUT", &switch, anna, json!({"allowed": allowed}));
    assert_eq!(allow(true).await.0, StatusCode::OK);
    let item = album.added(bot, "anna.png").await;
    assert_eq!(allow(false).await.0, StatusCode::OK);
    assert_eq!(album.refused(bot, &item).await.0, StatusCode::FORBIDDEN);
    assert_eq!(allow(true).await.0, StatusCode::OK);
    assert_eq!(album.take_out(bot, &item).await.0, StatusCode::NO_CONTENT);
}

/// Exactly these fields, and the adder only where the items themselves are
/// listed, which only somebody in the room can do.
#[tokio::test]
async fn the_adder_is_shown_with_the_item_and_nowhere_else() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let added = album.add(server.ben, "anna.png").await;
    let (_, listed) = server.get(&album.items(), server.outsider).await;
    assert_eq!(listed["items"], json!([added]));
    let mut fields: Vec<_> = added.as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort_unstable();
    assert_eq!(fields, [
        "added_by", "album_id", "attachment_mime", "attachment_name", "attachment_size", "attachment_url",
        "caption", "created_at", "id", "sort_order", "spoiler", "uploaded_by",
    ]);
    let albums = format!("/albums?scopeType=channel&scopeId={}", album.room);
    for path in [albums.clone(), format!("/albums/{}", album.id)] {
        let (status, body) = server.get(&path, server.outsider).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.to_string().contains("anna.png") && !body.to_string().contains("added_by"), "{body}");
    }
    server.state.wdb.remove_channel_member(&album.room, server.outsider).await.unwrap();
    for path in [albums, album.items()] {
        let (status, body) = server.get(&path, server.outsider).await;
        assert!(status.is_client_error() && !body.to_string().contains("added_by"), "{status} {body}");
    }
}

/// Taking an item out is not a delete of the file, nor of the message.
#[tokio::test(flavor = "multi_thread")]
async fn taking_an_item_out_leaves_the_file_open_everywhere_else() {
    let album = Album::start(ChannelKind::Text).await;
    let server = &album.server;
    let name = server.upload(&album.room, server.anna, b"made-up picture bytes").await;
    let address = format!("/uploads/{name}");
    let opens = || async {
        let request = Request::get(&address).extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001)))).body(Body::empty()).unwrap();
        build_app_router(server.state.clone()).oneshot(request).await.unwrap().status()
    };
    let message = server.say(&album.room, server.anna, &format!("look at {address}")).await;
    let other = server.state.wdb.create_album("channel", &album.room, "another", server.anna).await.unwrap();
    let kept = server.state.wdb.add_item(&other, &address, "kept", None, None, None, server.anna).await.unwrap();
    let item = album.added(server.ben, &name).await;

    assert_eq!(album.take_out(server.ben, &item).await.0, StatusCode::NO_CONTENT);
    assert_eq!(opens().await, StatusCode::OK);
    let items = server.state.wdb.list_items(&other).await.unwrap();
    assert_eq!(items.iter().map(|item| &item.item_id).collect::<Vec<_>>(), [&kept]);
    let (_, messages) = server.get(&format!("/messages/{}", album.room), server.outsider).await;
    assert!(messages.to_string().contains(&address), "{messages}");

    // Each other place still counts as a use, and the taken-out item does not.
    assert!(upload_in_use_elsewhere(&server.state, &name, &message).await, "the other album");
    server.state.wdb.delete_item(&other, &kept, server.anna).await.unwrap();
    assert!(!upload_in_use_elsewhere(&server.state, &name, &message).await);
    assert!(upload_in_use_elsewhere(&server.state, &name, "").await, "the message");
    // In no album any more, and still nobody closed the file.
    assert_eq!(opens().await, StatusCode::OK);
    assert_eq!(std::fs::read(server.file("uploads").join(&name)).unwrap(), b"made-up picture bytes");
}

impl Album {
    async fn arrange(&self, who: u64, ids: &[String]) -> (StatusCode, Value) {
        self.server.call("PUT", &format!("{}/reorder", self.items()), who, json!({"itemIds": ids})).await
    }

    async fn arrange_refused(&self, who: u64, ids: &[String]) -> (StatusCode, Value) {
        let seq = || self.server.state.wdb.engine().projection_state().applied_commit_seq();
        let (before, listed) = (seq(), self.listed().await);
        let answer = self.arrange(who, ids).await;
        assert!(answer.0.is_client_error(), "{answer:?}");
        assert_eq!((seq(), self.listed().await), (before, listed), "a refusal wrote something");
        answer
    }

    /// The stored item as it was before the adder was recorded.
    fn make_old(&self, item: &str) {
        let state = self.server.state.wdb.engine().projection_state();
        let mut old = AlbumItemsProjection::get_item(state, &self.id, item).unwrap().unwrap();
        old.added_by_user_id = None;
        state.insert("album_items", encode_key(&self.id, item), encode_record(&old), state.applied_commit_seq());
    }
}

#[tokio::test]
async fn the_order_of_an_album_is_saved_for_everybody() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let mut ids = Vec::new();
    for _ in 0..4 {
        ids.push(album.added(server.ben, "anna.png").await);
    }
    album.make_old(&ids[1]);
    assert_eq!(album.listed().await, ids, "by age until somebody arranges it");
    assert!(server.state.wdb.list_items(&album.id).await.unwrap().iter().all(|item| item.sort_order == 0));

    let order: Vec<String> = [2, 1, 3, 0].map(|at: usize| ids[at].clone()).to_vec();
    let (status, answer) = album.arrange(server.owner, &order).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (_, seen) = server.get(&album.items(), server.outsider).await;
    assert_eq!(answer["items"], seen["items"], "the answer is what everybody gets");
    assert_eq!(seen["items"].as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap()).collect::<Vec<_>>(), order);
    // Only the place changed: who added it stays, and an old item names nobody.
    assert_eq!(seen["items"][0]["added_by"], server.ben);
    assert!(seen["items"][1].get("added_by").is_none());
    let state = server.state.wdb.engine().projection_state();
    let version = |id: &str| state.get("album_items", &encode_key(&album.id, id)).unwrap()[14];
    assert_eq!((version(&ids[1]), version(&ids[2])), (1, 2));

    // The same order again writes nothing; one move writes one commit.
    let seq = state.applied_commit_seq();
    assert_eq!(album.arrange(server.owner, &order).await.0, StatusCode::OK);
    assert_eq!(state.applied_commit_seq(), seq);
    let back: Vec<String> = [0, 2, 1, 3].map(|at: usize| ids[at].clone()).to_vec();
    assert_eq!(album.arrange(server.owner, &back).await.0, StatusCode::OK);
    assert_eq!(state.applied_commit_seq(), seq + 1);
    // As if the machine stopped now: the log alone has it.
    let again = server.after_a_crash().await;
    let listed: Vec<String> = again.state.wdb.list_items(&album.id).await.unwrap().into_iter().map(|item| item.item_id).collect();
    assert_eq!(listed, back);
}

#[tokio::test]
async fn a_new_item_goes_to_the_end_of_an_arranged_album() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let (a, b, c) = (album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await);
    assert_eq!(album.arrange(server.owner, &[c.clone(), a.clone(), b.clone()]).await.0, StatusCode::OK);
    let (d, e) = (album.added(server.outsider, "anna.png").await, album.added(server.ben, "anna.png").await);
    assert_eq!(album.listed().await, [&c, &a, &b, &d, &e].map(String::clone));
    // Also after the last one was taken out.
    assert_eq!(album.take_out(server.owner, &e).await.0, StatusCode::NO_CONTENT);
    let f = album.added(server.ben, "anna.png").await;
    assert_eq!(album.listed().await, [c, a, b, d, f]);
}

#[tokio::test]
async fn an_order_that_is_not_the_album_is_refused() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let (a, b, gone) = (album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await);
    assert_eq!(album.take_out(server.owner, &gone).await.0, StatusCode::NO_CONTENT);
    let other = server.state.wdb.create_album("channel", &album.room, "other", server.owner).await.unwrap();
    let theirs = server.state.wdb.add_item(&other, "/uploads/anna.png", "x", None, None, None, server.owner).await.unwrap();
    for ids in [
        vec![], vec![&b], vec![&b, &b], vec![&b, &a, &a], vec![&b, &a, &gone], vec![&b, &gone], vec![&b, &theirs], vec![&b, &a, &theirs],
    ] {
        let ids: Vec<String> = ids.into_iter().cloned().collect();
        let (status, body) = album.arrange_refused(server.owner, &ids).await;
        assert_eq!(status, StatusCode::CONFLICT, "{ids:?}: {body}");
    }
    let (status, body) = album.arrange_refused(server.owner, &vec![a.clone(); 201]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("200"), "{body}");
}

#[tokio::test]
async fn only_the_albums_owner_and_staff_above_them_arrange_it() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let own = server.state.wdb.create_album("channel", &album.room, "of Anna", server.anna).await.unwrap();
    let owners = album;
    let annas = Album { server: Server { dir: tempfile::tempdir().unwrap(), state: owners.server.state.clone(), app: owners.server.app.clone(), bot_key: owners.server.bot_key.clone(), ..owners.server }, room: owners.room.clone(), id: own };
    let server = &annas.server;
    for album in [&owners, &annas] {
        let (a, b) = (album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await);
        let turned = [b, a];
        // Not who added the items either.
        for who in [server.ben, server.outsider, server.guest, server.bot] {
            assert_eq!(album.arrange_refused(who, &turned).await.0, StatusCode::FORBIDDEN, "user {who}");
        }
    }
    let turn = |album: &Album| { let state = server.state.clone(); let id = album.id.clone(); async move {
        let mut ids: Vec<String> = state.wdb.list_items(&id).await.unwrap().into_iter().map(|item| item.item_id).collect();
        ids.reverse();
        ids
    }};
    assert_eq!(owners.arrange_refused(server.admin, &turn(&owners).await).await.0, StatusCode::FORBIDDEN, "the server owner's album");
    for who in [server.anna, server.admin, server.owner] {
        assert_eq!(annas.arrange(who, &turn(&annas).await).await.0, StatusCode::OK, "user {who}");
    }
}

#[tokio::test]
async fn an_album_owner_who_may_not_write_here_does_not_arrange_it() {
    for reason in ["left", "timeout", "channel ban", "server ban", "mute", "announcements"] {
        let mut album = Album::start(if reason == "announcements" { ChannelKind::Announcement } else { ChannelKind::Gallery }).await;
        album.id = album.server.state.wdb.create_album("channel", &album.room, "of Anna", album.server.anna).await.unwrap();
        let server = &album.server;
        let mut ids = Vec::new();
        for _ in 0..2 {
            ids.insert(0, album.added(server.owner, "anna.png").await);
        }
        let lists = server.state.get_blacklist().await.unwrap();
        match reason {
            "left" => server.state.wdb.remove_channel_member(&album.room, server.anna).await.unwrap(),
            "timeout" => server.restrict(&album.room, server.anna).await,
            "channel ban" => lists.restrict_channel(&album.room, server.anna as i64, "ban", None).await.unwrap(),
            "server ban" => lists.add_user(server.anna as i64, "test", None).await.unwrap(),
            "mute" => server.state.wdb.mute_user(&album.room, server.owner, server.anna, chrono::Utc::now().timestamp_micros() + 600_000_000).await.unwrap(),
            _ => {}
        }
        let (status, body) = album.arrange_refused(server.anna, &ids).await;
        assert!([StatusCode::FORBIDDEN, StatusCode::NOT_FOUND, StatusCode::UNAUTHORIZED].contains(&status), "{reason}: {status} {body}");
    }
}

#[tokio::test]
async fn a_bot_arranges_its_own_album_inside_its_limits() {
    let mut album = Album::start(ChannelKind::Gallery).await;
    album.id = album.server.state.wdb.create_album("channel", &album.room, "of the bot", album.server.bot).await.unwrap();
    let server = &album.server;
    let (a, b) = (album.added(server.ben, "anna.png").await, album.added(server.ben, "anna.png").await);
    let policy = json!({"auth_policy": {"mode": "open", "allowGuest": true}, "bot_surface_limits": {"forumWaitAfter": 10, "writesPerMinutePerRoom": 1}});
    std::fs::write(server.file("admin_policies.json"), policy.to_string()).unwrap();
    assert_eq!(album.arrange(server.bot, &[b.clone(), a.clone()]).await.0, StatusCode::OK);
    assert_eq!(album.arrange_refused(server.bot, &[a, b]).await.0, StatusCode::TOO_MANY_REQUESTS);
}

/// Each of these stores whole records. None may undo another.
#[tokio::test(flavor = "multi_thread")]
async fn arranging_adding_and_removing_at_once_loses_nothing() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    for _ in 0..15 {
        let mut ids = Vec::new();
        for _ in 0..3 {
            ids.push(album.added(server.owner, "anna.png").await);
        }
        let mut order = album.listed().await;
        order.reverse();
        let (arranged, removed, added) = tokio::join!(
            album.arrange(server.owner, &order), album.take_out(server.owner, &ids[1]), album.added(server.ben, "anna.png"));
        assert!([StatusCode::OK, StatusCode::CONFLICT].contains(&arranged.0), "{arranged:?}");
        assert_eq!(removed.0, StatusCode::NO_CONTENT);
        let listed = album.listed().await;
        assert!(!listed.contains(&ids[1]), "a removed item came back");
        assert!(listed.contains(&added));
    }
}

/// The largest album that can be arranged, in one command.
#[tokio::test]
async fn two_hundred_items_are_arranged_at_once_and_one_more_is_too_many() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    for _ in 0..200 {
        server.state.wdb.add_item(&album.id, "/uploads/anna.png", "x", None, None, None, server.ben).await.unwrap();
    }
    let mut order = album.listed().await;
    order[1..].reverse();
    let started = std::time::Instant::now();
    assert_eq!(album.arrange(server.owner, &order).await.0, StatusCode::OK);
    println!("200 items: {:?}", started.elapsed());
    assert_eq!(album.listed().await, order);
    let again = server.after_a_crash().await;
    let listed: Vec<String> = again.state.wdb.list_items(&album.id).await.unwrap().into_iter().map(|item| item.item_id).collect();
    assert_eq!(listed, order, "all or nothing, from the log");
    order.push(album.added(server.ben, "anna.png").await);
    assert_eq!(album.arrange_refused(server.owner, &order).await.0, StatusCode::BAD_REQUEST);
}

/// Every changed item is stored whole, so long captions would make a tiny
/// request write very much while everybody else waits.
#[tokio::test]
async fn an_album_with_very_long_captions_is_not_arranged() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let caption = "a".repeat(400_000);
    for _ in 0..3 {
        server.state.wdb.add_item(&album.id, "/uploads/anna.png", "x", Some(&caption), None, None, server.ben).await.unwrap();
    }
    let ids = album.listed().await;
    let middle = [0, 2, 1].map(|at: usize| ids[at].clone());
    let (status, body) = album.arrange_refused(server.owner, &middle).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"].as_str().unwrap().contains("too long"), "{body}");
    // One moved item is little enough.
    assert_eq!(album.arrange(server.owner, &[1, 2, 0].map(|at: usize| ids[at].clone())).await.0, StatusCode::OK);
}

/// Who searches finds that something is there, and neither its name nor its words nor its file.
#[tokio::test]
async fn a_search_finds_a_covered_picture_and_keeps_it_covered() {
    let album = Album::start(ChannelKind::Planning).await;
    let server = &album.server;
    let body = json!({"attachmentUrl": "/uploads/anna.png", "attachmentName": "the ending.png", "caption": "the gardener did it", "spoiler": true});
    let (status, covered) = server.call("POST", &album.items(), server.ben, body).await;
    assert_eq!(status, StatusCode::OK, "{covered}");
    album.add(server.anna, "anna.png").await;
    let find = async |words: &str| {
        let (status, found) = server.call("GET", &format!("/projects/{}/search?q={words}&kind=file", album.room), server.anna, Value::Null).await;
        assert_eq!((status, found["total"].as_u64()), (StatusCode::OK, Some(1)), "{found}");
        found["items"][0].clone()
    };
    for words in ["ending", "gardener"] {
        let hit = find(words).await;
        assert_eq!((&hit["title"], &hit["snippet"], &hit["covered"], hit.get("link"), hit.get("state")), (&json!(""), &json!(""), &json!(true), None, None), "{hit}");
        assert_eq!(hit["workId"], format!("album-{}-item-{}", album.id, covered["item"]["id"].as_str().unwrap()));
    }
    let open = find("anna.png").await;
    assert_eq!((&open["title"], &open["link"], open.get("covered")), (&json!("anna.png"), &json!("/uploads/anna.png"), None), "{open}");

    // A room that covers everything covers this one too, and what it says to those who follow it.
    let said = server.state.wdb.send_message(&album.room, server.ben, "it was the gardener", false, &[]).await.unwrap();
    let follow = json!({"channels": [{"channelId": album.room}]});
    let heard = server.call("POST", "/following/poll", server.anna, follow.clone()).await.1;
    assert_eq!(heard["channels"][0]["messages"][0]["text"], "it was the gardener", "{said:?} {heard}");
    // What a message hides between its marks is found, and the piece of it that is shown does not say it.
    server.state.wdb.send_message(&album.room, server.ben, "the last page: ||![the butler](/uploads/butler.png)|| so now", false, &[]).await.unwrap();
    for words in ["page", "butler"] {
        let (_, found) = server.call("GET", &format!("/projects/{}/search?q={words}&kind=message", album.room), server.anna, Value::Null).await;
        assert_eq!((found["total"].as_u64(), &found["items"][0]["snippet"]), (Some(1), &json!("the last page: ••• so now")), "{found}");
    }
    server.state.wdb.update_channel(&album.room, &json!({"force_spoiler": true}), server.owner).await.unwrap();
    assert_eq!(find("anna.png").await["covered"], true);
    // A word that is in a covered message and in the name of its file gives one line.
    let file = [wabidb::projections::messages::FileAttachmentRecord { file_url: "/uploads/raft.png".into(), file_name: "raft.png".into(), file_size: 1 }];
    server.state.wdb.send_message(&album.room, server.ben, "on the raft", false, &file).await.unwrap();
    let (_, both) = server.call("GET", &format!("/projects/{}/search?q=raft", album.room), server.anna, Value::Null).await;
    assert_eq!((both["total"].as_u64(), &both["items"][0]["state"]), (Some(1), &json!("spoiler")), "{both}");
    let heard = server.call("POST", "/following/poll", server.anna, follow).await.1;
    assert_eq!(heard["channels"][0]["messages"][0]["text"], "Spoiler message", "{heard}");
}
