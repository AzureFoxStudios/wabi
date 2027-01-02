//! Albums and their pictures, galleries, incidents, suggestions in documents and signals in calls:
//! how long a text can be, and that all of it counts with what an account writes in an hour.
use axum::http::StatusCode;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};
use yrs::{Doc, ReadTxn, StateVector, Text, Transact};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::Server;

const HOUR: usize = 20_000_000;
const DOCUMENTS_AN_HOUR: usize = 100_000_000;

async fn room(s: &Server, name: &str, kind: ChannelKind) -> String {
    let room = s.state.wdb.create_channel(name, kind, s.owner, false).await.unwrap();
    for person in [s.admin, s.anna, s.ben] {
        s.state.wdb.add_channel_member(&room, person, MemberRole::Member).await.unwrap();
    }
    room
}

fn refused((status, answer): (StatusCode, Value), code: &str) {
    assert!(status.is_client_error(), "{status} {answer}");
    assert_eq!(answer["code"], code, "{answer}");
    assert!(!answer["error"].as_str().unwrap().is_empty());
}

fn fine((status, answer): (StatusCode, Value)) -> Value {
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

async fn album(s: &Server, room: &str, who: u64) -> String {
    let album = fine(s.call("POST", "/albums", who, json!({"scopeType": "channel", "scopeId": room, "name": "Summer"})).await);
    format!("/albums/{}", album["album"]["id"].as_str().unwrap())
}

fn picture(name: &str, caption: &str) -> Value {
    json!({"attachmentUrl": "/uploads/a.png", "attachmentName": name, "attachmentMime": "image/png", "caption": caption})
}

fn work(title: &str, caption: &str) -> Value {
    json!({"title": title, "caption": caption, "attachmentUrl": "/uploads/a.png", "mimeType": "image/png", "category": "art", "isWip": false})
}

fn incident(title: &str, description: &str) -> Value {
    json!({"title": title, "description": description, "severity": "high"})
}

#[tokio::test]
async fn names_captions_and_links_have_a_longest_length() {
    let s = Server::start().await;
    let gallery = room(&s, "gallery", ChannelKind::Gallery).await;
    let incidents = room(&s, "incidents", ChannelKind::Incident).await;
    let (name, caption) = ("ภ".repeat(300), "ภ".repeat(20_000));
    let (long_name, long_caption) = (format!("{name}a"), format!("{caption}a"));

    refused(s.call("POST", "/albums", s.anna, json!({"scopeType": "channel", "scopeId": gallery, "name": long_name})).await, "title_too_long");
    let items = format!("{}/items", album(&s, &gallery, s.anna).await);
    let item = fine(s.call("POST", &items, s.anna, picture(&name, &caption)).await);
    refused(s.call("POST", &items, s.anna, picture(&long_name, "")).await, "title_too_long");
    refused(s.call("POST", &items, s.anna, picture("a", &long_caption)).await, "caption_too_long");
    let mut link = picture("a", "");
    link["attachmentUrl"] = json!(format!("https://example.com/{}", "a".repeat(4_000)));
    refused(s.call("POST", &items, s.anna, link).await, "link_too_long");
    let words = format!("{items}/{}/words", item["item"]["id"].as_str().unwrap());
    refused(s.call("PUT", &words, s.anna, json!({"attachmentName": "a", "caption": long_caption})).await, "caption_too_long");

    let works = format!("/gallery/{gallery}/works");
    let made = fine(s.call("POST", &works, s.anna, work(&name, &caption)).await);
    refused(s.call("POST", &works, s.anna, work(&long_name, "")).await, "title_too_long");
    refused(s.call("POST", &works, s.anna, work("a", &long_caption)).await, "caption_too_long");
    let one = format!("{works}/{}", made["work_id"].as_str().unwrap());
    refused(s.call("PUT", &one, s.anna, json!({"title": "a", "caption": long_caption, "category": "art", "isWip": false})).await, "caption_too_long");
    let comment = |text: &str| json!({"comment": text, "xPercent": 1.0, "yPercent": 1.0});
    fine(s.call("POST", &format!("{one}/feedback"), s.ben, comment(&caption)).await);
    refused(s.call("POST", &format!("{one}/feedback"), s.ben, comment(&long_caption)).await, "caption_too_long");

    let path = format!("/incidents/{incidents}");
    let made = fine(s.call("POST", &path, s.anna, incident(&name, &caption)).await);
    refused(s.call("POST", &path, s.anna, incident("a", &long_caption)).await, "caption_too_long");
    refused(s.call("PUT", &format!("{path}/{}", made["incident_id"].as_str().unwrap()), s.anna, json!({"status": long_name})).await, "title_too_long");
}

#[tokio::test]
async fn what_was_longer_before_can_still_be_changed() {
    let s = Server::start().await;
    let incidents = room(&s, "incidents", ChannelKind::Incident).await;
    let (title, text) = ("a".repeat(400), "a".repeat(30_000));
    let id = s.state.wdb.create_incident(&incidents, &title, &text, "high", s.anna).await.unwrap();
    let path = format!("/incidents/{incidents}/{id}");
    fine(s.call("PUT", &path, s.anna, json!({"status": "watching"})).await);
    fine(s.call("PUT", &path, s.anna, json!({"description": &text[..25_000]})).await);
    refused(s.call("PUT", &path, s.anna, json!({"description": text})).await, "caption_too_long");
}

#[tokio::test]
async fn three_hundred_photos_go_into_an_album_at_once() {
    let s = Server::start().await;
    let gallery = room(&s, "gallery", ChannelKind::Gallery).await;
    let items = format!("{}/items", album(&s, &gallery, s.anna).await);
    let caption = "On the way to the lake, the second day. ".repeat(10);
    let added = futures::future::join_all((0..300).map(|n| {
        let photo = picture(&format!("IMG_{n:04}.jpg"), &caption);
        let items = &items;
        let s = &s;
        async move { s.call("POST", items, s.anna, photo).await.0 }
    })).await;
    assert!(added.iter().all(|status| *status == StatusCode::OK), "{added:?}");
    assert_eq!(fine(s.get(&items, s.ben).await)["items"].as_array().unwrap().len(), 300);
}

#[tokio::test]
async fn pictures_works_and_incidents_count_with_what_an_account_writes_in_an_hour() {
    let s = Server::start().await;
    let gallery = room(&s, "gallery", ChannelKind::Gallery).await;
    let incidents = format!("/incidents/{}", room(&s, "incidents", ChannelKind::Incident).await);
    let album = album(&s, &gallery, s.anna).await;
    let items = format!("{album}/items");
    let works = format!("/gallery/{gallery}/works");
    let long = "🙂".repeat(20_000);
    let mut ids = Vec::new();
    for name in ["a", "b", "c"] {
        ids.push(fine(s.call("POST", &items, s.anna, picture(name, &long)).await)["item"]["id"].clone());
    }
    let work_of_anna = fine(s.call("POST", &works, s.anna, work("a", "")).await)["work_id"].as_str().unwrap().to_owned();
    let incident_of_anna = fine(s.call("POST", &incidents, s.anna, incident("a", "")).await)["incident_id"].as_str().unwrap().to_owned();

    // 80,000 bytes each: 250 of them are an hour. Covering one and another order store it once more.
    for (method, path, body) in [
        ("POST", items.clone(), picture("a", &long)),
        ("PUT", format!("{items}/{}/spoiler", ids[0].as_str().unwrap()), json!({"spoiler": true})),
        ("PUT", format!("{items}/{}/words", ids[0].as_str().unwrap()), json!({"attachmentName": "a", "caption": long})),
        ("POST", works.clone(), work("a", &long)),
        ("PUT", format!("{works}/{work_of_anna}"), json!({"title": "a", "caption": long, "category": "art", "isWip": false})),
        ("POST", format!("{works}/{work_of_anna}/feedback"), json!({"comment": long, "xPercent": 1.0, "yPercent": 1.0})),
        ("POST", incidents.clone(), incident("a", &long)),
        ("PUT", format!("{incidents}/{incident_of_anna}"), json!({"description": long})),
    ] {
        s.state.writing_budget.pass_an_hour_for_tests();
        s.state.writing_budget.write_for_tests(s.anna, HOUR - 170_000);
        // An incident that is sent as it is already is not stored again.
        let once_more = |n: usize| {
            let mut body = body.clone();
            if body.get("description").is_some() { body["title"] = json!(n.to_string()) }
            body
        };
        for n in 0..2 {
            fine(s.call(method, &path, s.anna, once_more(n)).await);
        }
        refused(s.call(method, &path, s.anna, once_more(2)).await, "too_much_written");
    }
    let as_it_is = json!({"title": "1", "description": long});
    fine(s.call("PUT", &format!("{incidents}/{incident_of_anna}"), s.anna, as_it_is).await);

    // A change stores the link once more, also one that is longer than a new one may be.
    let link = format!("https://example.com/{}", "a".repeat(60_000));
    let album_id = album.rsplit('/').next().unwrap();
    let far = s.state.wdb.add_item(album_id, &link, "far", None, None, None, s.anna).await.unwrap();
    let far_work = s.state.wdb.upload_gallery_work(&gallery, "far", "", &link, "image/png", "art", false, s.anna).await.unwrap();
    for (path, body) in [
        (format!("{items}/{far}/words"), json!({"attachmentName": "near", "caption": ""})),
        (format!("{works}/{far_work}"), json!({"title": "near", "caption": "", "category": "art", "isWip": false})),
    ] {
        s.state.writing_budget.pass_an_hour_for_tests();
        s.state.writing_budget.write_for_tests(s.anna, HOUR - 100_000);
        fine(s.call("PUT", &path, s.anna, body.clone()).await);
        refused(s.call("PUT", &path, s.anna, body).await, "too_much_written");
    }

    // An order is known to be long only once it is stored, so the next one is refused.
    s.state.writing_budget.pass_an_hour_for_tests();
    let small = fine(s.call("POST", "/albums", s.anna, json!({"scopeType": "channel", "scopeId": gallery, "name": "Winter"})).await);
    let small = format!("/albums/{}", small["album"]["id"].as_str().unwrap());
    let mut order = Vec::new();
    for name in ["a", "b", "c"] {
        order.push(fine(s.call("POST", &format!("{small}/items"), s.anna, picture(name, &long)).await)["item"]["id"].clone());
    }
    s.state.writing_budget.pass_an_hour_for_tests();
    s.state.writing_budget.write_for_tests(s.anna, HOUR - 50_000);
    order.rotate_left(1);
    fine(s.call("PUT", &format!("{small}/items/reorder"), s.anna, json!({"itemIds": order})).await);
    order.rotate_left(1);
    refused(s.call("PUT", &format!("{small}/items/reorder"), s.anna, json!({"itemIds": order})).await, "too_much_written");

    // Nobody else waits, admins bring in whole collections, and all of it can be read and deleted.
    fine(s.call("POST", &items, s.ben, picture("a", &long)).await);
    s.state.writing_budget.write_for_tests(s.admin, 2 * HOUR);
    fine(s.call("POST", &items, s.admin, picture("a", &long)).await);
    assert_eq!(s.get(&small, s.anna).await.0, StatusCode::OK);
    assert_eq!(s.call("DELETE", &small, s.anna, Value::Null).await.0, StatusCode::NO_CONTENT);
}

fn document(body: &str) -> String {
    let doc = Doc::new();
    let (title, text) = (doc.get_or_insert_text("title"), doc.get_or_insert_text("body"));
    doc.get_or_insert_map("data");
    let mut changes = doc.transact_mut();
    title.insert(&mut changes, 0, "Shared lesson");
    text.insert(&mut changes, 0, body);
    drop(changes);
    let update = doc.transact().encode_state_as_update_v1(&StateVector::default());
    STANDARD.encode(update)
}

#[tokio::test]
async fn suggestions_count_with_what_documents_take_in() {
    let s = Server::start().await;
    let text = "A page of a lesson. ".repeat(500);
    let id = uuid::Uuid::new_v4().to_string();
    let new = json!({"id": id, "kind": "document", "format": "markdown", "mode": "live", "update": document(&text)});
    fine(s.call("POST", "/workspace/artifacts", s.anna, new).await);
    let grants = json!({"expectedRevision": 1, "grants": {s.ben.to_string(): "commenter"}, "channelId": null, "channelRole": "viewer", "mode": "live"});
    let shared = fine(s.call("POST", &format!("/workspace/artifacts/{id}/access"), s.anna, grants).await);
    let reviews = format!("/workspace/artifacts/{id}/reviews");
    let suggest = async |proposal: &str| {
        s.call("POST", &reviews, s.ben, json!({"action": "add", "id": uuid::Uuid::new_v4().to_string(), "kind": "suggestion",
            "body": "Like this?", "proposal": proposal, "baseSequence": shared["meta"]["sequence"]})).await
    };
    // Somebody goes through the whole lesson.
    for n in 0..60 {
        assert_eq!(suggest(&text).await.0, StatusCode::OK, "{n}");
    }
    s.state.document_budget.pass_an_hour_for_tests();
    s.state.document_budget.write_for_tests(s.ben, DOCUMENTS_AN_HOUR - 5_000);
    refused(suggest(&text).await, "too_much_written");
    s.state.document_budget.pass_an_hour_for_tests();
    fine(suggest(&text).await);
}

#[tokio::test]
async fn a_shared_file_counts_whole_when_it_is_stored_whole() {
    const AN_HOUR: usize = 2_000_000_000;
    let s = Server::start().await;
    let id = uuid::Uuid::new_v4().to_string();
    // Stored as 400,000 bytes and a little.
    let new = json!({"id": id, "kind": "document", "format": "markdown", "mode": "live", "update": document(&"a".repeat(300_000))});
    fine(s.call("POST", "/workspace/artifacts", s.anna, new).await);
    let file = format!("/workspace/artifacts/{id}");
    let share = async |revision: u64, role: &str| {
        let grants = json!({"expectedRevision": revision, "grants": {s.ben.to_string(): role}, "channelId": null, "channelRole": "viewer", "mode": "live"});
        s.call("POST", &format!("{file}/access"), s.anna, grants).await
    };
    let comment = async |who: u64| {
        let new = json!({"action": "add", "id": uuid::Uuid::new_v4().to_string(), "kind": "comment", "body": "Good."});
        s.call("POST", &format!("{file}/reviews"), who, new).await
    };
    fine(share(1, "viewer").await);
    s.state.whole_document_budget.write_for_tests(s.anna, AN_HOUR - 1_400_000);
    fine(share(2, "commenter").await);
    let said = fine(comment(s.anna).await)["reviews"][0]["id"].clone();
    refused(share(3, "editor").await, "too_much_written");
    refused(comment(s.anna).await, "too_much_written");
    // What is refused changes nothing, a short change to the text still goes in, and nobody else waits.
    let seen = fine(s.call("POST", &format!("{file}/sync"), s.ben, json!({"vector": ""})).await);
    assert_eq!((seen["meta"]["role"].as_str(), seen["reviews"].as_array().map(Vec::len)), (Some("commenter"), Some(1)));
    let line = json!({"update": document("One more line."), "generation": 1});
    let sequence = fine(s.call("POST", &format!("{file}/sync"), s.anna, line).await)["meta"]["sequence"].clone();
    assert_ne!(sequence, seen["meta"]["sequence"]);
    fine(comment(s.ben).await);
    // Taking something back goes on: a comment is done, somebody may do less.
    fine(s.call("POST", &format!("{file}/reviews"), s.anna, json!({"action": "resolve", "id": said})).await);
    refused(s.call("POST", &format!("{file}/reviews"), s.anna, json!({"action": "reopen", "id": said})).await, "too_much_written");
    fine(s.call("POST", &format!("{file}/reviews"), s.anna, json!({"action": "delete", "id": said})).await);
    fine(share(3, "viewer").await);
    refused(share(4, "commenter").await, "too_much_written");
    s.state.taking_back_budget.write_for_tests(s.anna, 199_000_000);
    refused(share(4, "viewer").await, "too_much_written");
    s.state.whole_document_budget.pass_an_hour_for_tests();
    fine(share(4, "commenter").await);
}

#[tokio::test]
async fn a_change_that_is_refused_counts_nowhere() {
    let s = Server::start().await;
    let id = uuid::Uuid::new_v4().to_string();
    let new = json!({"id": id, "kind": "document", "format": "markdown", "mode": "live", "update": document("A lesson.")});
    fine(s.call("POST", "/workspace/artifacts", s.anna, new).await);
    let change = async |letters: usize| {
        let doc = Doc::new();
        let text = doc.get_or_insert_text("body");
        text.insert(&mut doc.transact_mut(), 0, &"a".repeat(letters));
        let update = STANDARD.encode(doc.transact().encode_state_as_update_v1(&StateVector::default()));
        s.call("POST", &format!("/workspace/artifacts/{id}/sync"), s.anna, json!({"update": update, "generation": 1})).await
    };
    // The next one is the change that stores the file whole.
    for n in 0..31 {
        assert_eq!(change(1).await.0, StatusCode::OK, "{n}");
    }
    s.state.document_budget.pass_an_hour_for_tests();
    s.state.document_budget.write_for_tests(s.anna, DOCUMENTS_AN_HOUR - 10_000);
    s.state.whole_document_budget.write_for_tests(s.anna, 2_000_000_000 - 1_000);
    for _ in 0..5 {
        refused(change(3_000).await, "too_much_written");
    }
    s.state.whole_document_budget.pass_an_hour_for_tests();
    fine(change(3_000).await);
    fine(change(3_000).await);
}

#[tokio::test]
async fn signals_of_a_call_have_an_hour_of_their_own() {
    let s = Server::start().await;
    let voice = room(&s, "voice", ChannelKind::Voice).await;
    let id = format!("channel:{voice}");
    let session = json!({"session_id": id, "channel_id": voice, "call_type": "audio-call", "max_participants": 20, "transport": "wabidb"});
    fine(s.call("POST", "/calls/sessions", s.anna, session).await);
    for person in [s.anna, s.ben] {
        fine(s.call("POST", &format!("/calls/sessions/{id}/join"), person, json!({"stable_user_id": format!("user-{person}")})).await);
    }
    let signals = format!("/calls/sessions/{id}/signals");
    let signal = async |who: u64, bytes: usize| s.call("POST", &signals, who, json!({"signal_type": "offer", "payload": "a".repeat(bytes)})).await;
    // An evening of people coming and going.
    for n in 0..500 {
        assert_eq!(signal(s.anna, 3_000).await.0, StatusCode::OK, "{n}");
    }
    s.state.writing_budget.write_for_tests(s.anna, HOUR);
    s.state.signal_budget.write_for_tests(s.anna, HOUR - 1_500_000 - 100_000);
    fine(signal(s.anna, 60_000).await);
    refused(signal(s.anna, 60_000).await, "too_much_written");
    fine(signal(s.ben, 60_000).await);
    // Whoever is refused stays in the call and can leave it.
    fine(s.call("POST", &format!("/calls/sessions/{id}/leave"), s.anna, Value::Null).await);
}

#[tokio::test]
async fn settings_have_a_longest_length_and_an_hour_of_their_own() {
    let s = Server::start().await;
    let layout = |bytes: usize| json!({"layoutJson": json!({"layout": {"panels": "a".repeat(bytes)}}).to_string()});
    // Somebody tries out layouts and themes for an hour.
    for n in 0..500 {
        assert_eq!(s.call("PUT", "/user/layout", s.anna, layout(8_000)).await.0, StatusCode::OK, "{n}");
    }
    fine(s.call("PUT", "/user/layout", s.anna, layout(200_000)).await);
    refused(s.call("PUT", "/user/layout", s.anna, layout(300_000)).await, "settings_too_long");
    refused(s.call("POST", "/user/theme", s.anna, json!({"custom_theme": {"name": "a".repeat(300_000)}})).await, "settings_too_long");
    // What was longer before can be changed as long as it does not grow.
    let long = json!({"layout": {"panels": "a".repeat(400_000)}}).to_string();
    s.state.wdb.upsert_user_layout(s.ben, &long).await.unwrap();
    fine(s.call("PUT", "/user/layout", s.ben, layout(390_000)).await);
    refused(s.call("PUT", "/user/layout", s.ben, layout(395_000)).await, "settings_too_long");

    s.state.settings_budget.pass_an_hour_for_tests();
    s.state.settings_budget.write_for_tests(s.anna, 50_000_000 - 100_000);
    for (method, path, body) in [
        ("PUT", "/user/layout", layout(150_000)), ("POST", "/user/theme", json!({"theme_id": "dark"})),
        ("POST", "/user/theme/reset", Value::Null), ("POST", "/user/profile-media", json!({"banner_url": "/uploads/a.png"})),
    ] {
        refused(s.call(method, path, s.anna, body).await, "too_much_written");
    }
    // Name, bio and status are a record of their own and count with it.
    let status = json!({"statusMessage": "back at nine"});
    s.state.settings_budget.pass_an_hour_for_tests();
    s.state.settings_budget.write_for_tests(s.anna, 50_000_000 - 8_000);
    fine(s.call("PUT", "/user/settings", s.anna, status.clone()).await);
    refused(s.call("PUT", "/user/settings", s.anna, status).await, "too_much_written");
    let mut anna = s.socket(s.anna).await;
    let (_, answer) = anna.ask("update-profile", json!({"bio": "hello", "requestId": "one"}), &["profile-update-failed", "profile-updated"]).await;
    assert_eq!((&answer["code"], &answer["profileRequestId"]), (&json!("too_much_written"), &json!("one")), "{answer}");
    // What an account writes elsewhere has nothing to do with it, and an hour later it goes on.
    s.state.settings_budget.pass_an_hour_for_tests();
    s.state.writing_budget.write_for_tests(s.anna, HOUR);
    fine(s.call("PUT", "/user/layout", s.anna, layout(8_000)).await);
}
