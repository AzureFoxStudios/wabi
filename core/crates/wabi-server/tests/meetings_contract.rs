//! A meeting in a room: who makes, answers, moves and cancels it, who sees it, and the
//! knock ten minutes before.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{world, World};
use serde_json::{json, Value};
use wabi_server::{adapter::MeetingFields, meeting_knocks, state::AppState};
use wabidb::{
    domain::ChannelKind,
    engine::wabi_store::WabiStore,
    projections::meetings::{Coming, MeetingAnswer},
};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

/// The ids of what is knocked for at this time.
async fn look(state: &AppState, now: i64) -> Vec<String> {
    meeting_knocks::look(state, now).await.into_iter().map(|meeting| meeting.record.meeting_id).collect()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn with(mut body: Value, more: Value) -> Value {
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

async fn ask(w: &World, room: &str, who: &str, more: Value) -> (u16, Value) {
    let body = json!({"operationId": uuid::Uuid::new_v4(), "title": "Plan the next field", "startsAtMillis": now() + 2 * HOUR, "lengthMinutes": 60});
    w.call(Method::POST, &format!("/meetings/{room}"), who, with(body, more)).await
}

async fn asked(w: &World, room: &str, who: &str, more: Value) -> Value {
    let (status, row) = ask(w, room, who, more).await;
    assert_eq!(status, 200, "{row}");
    row
}

fn at(row: &Value) -> String {
    format!("/meetings/{}/{}", row["channelId"].as_str().unwrap(), row["meetingId"].as_str().unwrap())
}

async fn answer(w: &World, who: &str, row: &Value, coming: &str, more: Value) -> (u16, Value) {
    let body = json!({"coming": coming, "forMove": row["moves"]});
    w.call(Method::POST, &format!("{}/answer", at(row)), who, with(body, more)).await
}

async fn change(w: &World, who: &str, row: &Value, more: Value) -> (u16, Value) {
    let body = json!({
        "expectedRevision": row["revision"], "title": row["title"], "note": row["note"], "startsAtMillis": row["startsAtMillis"],
        "lengthMinutes": row["lengthMinutes"], "voiceChannelId": row["voiceChannelId"], "askedUserIds": row["askedUserIds"]
    });
    w.call(Method::PUT, &at(row), who, with(body, more)).await
}

async fn cancel(w: &World, who: &str, row: &Value) -> (u16, Value) {
    w.call(Method::POST, &format!("{}/cancel", at(row)), who, json!({"expectedRevision": row["revision"]})).await
}

async fn seen(w: &World, room: &str, who: &str) -> Vec<Value> {
    let (status, all) = w.call(Method::GET, &format!("/meetings/{room}"), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all["meetings"].as_array().unwrap().clone()
}

async fn everywhere(w: &World, who: &str) -> Vec<Value> {
    let (status, all) = w.call(Method::GET, "/meetings", who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all["meetings"].as_array().unwrap().clone()
}

fn who_comes(row: &Value) -> Vec<(u64, &str)> {
    row["answers"].as_array().unwrap().iter().map(|one| (one["userId"].as_u64().unwrap(), one["coming"].as_str().unwrap())).collect()
}

#[tokio::test]
async fn a_meeting_is_made_answered_and_still_there_after_a_restart() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let id = uuid::Uuid::new_v4();
    let start = now() + 2 * HOUR;
    let body = json!({"operationId": id, "startsAtMillis": start, "askedUserIds": [w.milo, w.milo, w.hana], "note": " Bring the map "});
    let row = asked(&w, &room, &hana, body.clone()).await;
    assert_eq!((&row["note"], &row["askedUserIds"], &row["mayChange"]), (&json!("Bring the map"), &json!([w.milo]), &json!(true)));
    assert_eq!(who_comes(&row), [(w.hana, "yes")], "who makes it comes");

    let (_, people) = w.call(Method::GET, &format!("/meetings/{room}/people"), &hana, Value::Null).await;
    assert_eq!(people, json!({"people": [{"id": w.milo, "name": "milo"}]}));

    // The same request once more, as after a lost answer: no second meeting.
    assert_eq!(asked(&w, &room, &hana, body.clone()).await["meetingId"], row["meetingId"]);
    assert_eq!(ask(&w, &room, &milo, body).await.0, 409, "somebody else's id");
    assert_eq!(seen(&w, &room, &milo).await.len(), 1);

    assert_eq!(everywhere(&w, &milo).await.len(), 1);
    let (status, now) = answer(&w, &milo, &row, "maybe", json!({})).await;
    assert_eq!((status, who_comes(&now)), (200, vec![(w.hana, "yes"), (w.milo, "maybe")]));
    assert_eq!((&now["revision"], &now["mayChange"]), (&row["revision"], &json!(false)));
    let (_, now) = answer(&w, &milo, &row, "yes", json!({"lateMinutes": 5})).await;
    assert_eq!(now["answers"][1]["lateMinutes"], 5);
    answer(&w, &hana, &row, "maybe", json!({})).await;
    let rows = everywhere(&w, &milo).await;
    assert_eq!(who_comes(&rows[0]), [(w.hana, "maybe"), (w.milo, "yes")], "a change of mind keeps the place");
    answer(&w, &hana, &row, "yes", json!({})).await;

    let w = w.restart().await;
    let rows = seen(&w, &room, &w.person(w.hana)).await;
    assert_eq!((rows.len(), who_comes(&rows[0])), (1, vec![(w.hana, "yes"), (w.milo, "yes")]));
    let (_, now) = answer(&w, &w.person(w.milo), &rows[0], "no", json!({"lateMinutes": 5})).await;
    assert_eq!(now["answers"][1]["lateMinutes"], 0);
}

#[tokio::test]
async fn moving_asks_again_and_an_answer_for_the_old_time_does_not_count() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let row = asked(&w, &room, &hana, json!({})).await;
    answer(&w, &milo, &row, "yes", json!({})).await;

    let (status, renamed) = change(&w, &hana, &row, json!({"title": "Plan the river"})).await;
    assert_eq!((status, who_comes(&renamed).len(), &renamed["movedFromMillis"]), (200, 2, &Value::Null), "another name changes nobody's day");
    assert_eq!(change(&w, &hana, &row, json!({"title": "Old page"})).await.0, 409);

    let later = row["startsAtMillis"].as_i64().unwrap() + HOUR;
    let (status, moved) = change(&w, &hana, &renamed, json!({"startsAtMillis": later})).await;
    assert_eq!((status, who_comes(&moved), &moved["movedFromMillis"]), (200, vec![(w.hana, "yes")], &row["startsAtMillis"]));
    let (status, why) = answer(&w, &milo, &row, "yes", json!({})).await;
    assert_eq!(status, 409, "{why}");
    assert_eq!(answer(&w, &milo, &moved, "yes", json!({})).await.0, 200);

    // Pressed first, sent last: the later press stays.
    let (_, row) = answer(&w, &milo, &moved, "no", json!({"pressedAgoMillis": HOUR})).await;
    assert_eq!(who_comes(&row)[1], (w.milo, "yes"));
    // Yes, then a no without a signal, then yes again on the computer: the no comes in last and does not win.
    let no_pressed = now();
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    answer(&w, &milo, &moved, "yes", json!({})).await;
    let (_, row) = answer(&w, &milo, &moved, "no", json!({"pressedAgoMillis": now() - no_pressed})).await;
    assert_eq!(who_comes(&row)[1], (w.milo, "yes"));
    // There and back again: nobody has said yes to that since.
    let (_, away) = change(&w, &hana, &moved, json!({"startsAtMillis": later + HOUR})).await;
    let (status, moved) = change(&w, &hana, &away, json!({"startsAtMillis": later})).await;
    assert_eq!((status, who_comes(&moved)), (200, vec![(w.hana, "yes")]));
    // Pressed without a signal before that, sent after it: the hour is the same and it still does not count.
    assert_eq!(answer(&w, &milo, &row, "yes", json!({"pressedAgoMillis": MINUTE})).await.0, 409);
    answer(&w, &milo, &moved, "yes", json!({})).await;
    // From the future, as if that device's clock ran backwards: it counts as pressed now.
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let (_, row) = answer(&w, &milo, &moved, "no", json!({"pressedAgoMillis": -HOUR})).await;
    assert_eq!(who_comes(&row)[1], (w.milo, "no"));
}

#[tokio::test]
async fn a_moderator_who_repairs_a_word_changes_nothing_else() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo, w.moderator]).await;
    let shed = w.state.wdb.create_channel("Shed", ChannelKind::Voice, w.hana, true).await.unwrap();
    w.join(&shed, w.hana).await;
    w.state.get_blacklist().await.unwrap().restrict_channel(&shed, w.moderator as i64, "test", None).await.unwrap();
    let (hana, moderator) = (w.person(w.hana), w.person(w.moderator));
    asked(&w, &room, &hana, json!({"voiceChannelId": shed, "askedUserIds": [w.moderator]})).await;
    let row = seen(&w, &room, &moderator).await.remove(0);
    assert_eq!(row["voiceChannelId"], Value::Null, "closed to them");
    let (status, saved) = change(&w, &moderator, &row, json!({"title": "Plan the field"})).await;
    assert_eq!((status, &saved["askedUserIds"]), (200, &json!([w.moderator])), "still for one person, not for everybody");
    let row = seen(&w, &room, &hana).await.remove(0);
    assert_eq!(row["voiceChannelId"], json!(shed));
    // Whoever sees it can take it away.
    let (_, saved) = change(&w, &hana, &row, json!({"voiceChannelId": null})).await;
    assert_eq!(saved["voiceChannelId"], Value::Null);
}

#[tokio::test]
async fn who_made_it_or_a_moderator_changes_it_and_it_stays_when_it_is_cancelled() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo, w.moderator, w.admin]).await;
    let (hana, milo, moderator) = (w.person(w.hana), w.person(w.milo), w.person(w.moderator));
    let row = asked(&w, &room, &hana, json!({})).await;
    assert_eq!(change(&w, &milo, &row, json!({"title": "Mine now"})).await.0, 403);
    assert_eq!(cancel(&w, &milo, &row).await.0, 403);
    let (status, renamed) = change(&w, &moderator, &row, json!({"title": "Fields"})).await;
    assert_eq!(status, 200, "{renamed}");
    let of_admin = asked(&w, &room, &w.person(w.admin), json!({})).await;
    assert_eq!(cancel(&w, &moderator, &of_admin).await.0, 403, "not of somebody above them");

    let (status, gone) = cancel(&w, &hana, &renamed).await;
    assert_eq!((status, &gone["state"]), (200, &json!("cancelled")));
    assert_eq!(cancel(&w, &hana, &gone).await.0, 200, "twice is no mistake");
    assert_eq!(answer(&w, &milo, &gone, "yes", json!({})).await.0, 409);
    assert_eq!(change(&w, &hana, &gone, json!({"title": "Back"})).await.0, 409);
    assert!(seen(&w, &room, &milo).await.iter().any(|row| row["state"] == "cancelled"), "whoever comes back has to see it");
}

#[tokio::test]
async fn whoever_wrote_a_great_deal_waits_but_can_still_call_it_off() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let row = asked(&w, &room, &hana, json!({})).await;
    let hour = &w.state.writing_budget;
    hour.write_for_tests(w.hana, 20_000_000);
    for (status, why) in [
        ask(&w, &room, &hana, json!({})).await,
        change(&w, &hana, &row, json!({"title": "Fields"})).await,
        answer(&w, &hana, &row, "maybe", json!({})).await,
        w.call(Method::POST, &format!("{}/keep", at(&row)), &hana, json!({"keepFor": "7d"})).await,
    ] {
        assert_eq!((status, &why["code"]), (429, &json!("too_much_written")), "{why}");
    }
    assert_eq!(answer(&w, &milo, &row, "yes", json!({})).await.0, 200, "everybody has an hour of their own");
    assert_eq!(cancel(&w, &hana, &row).await.0, 200);
    hour.pass_an_hour_for_tests();
    asked(&w, &room, &hana, json!({})).await;
}

/// One that was over an hour ago, which nobody can make through the door.
async fn was(w: &World, room: &str, keep_millis: Option<i64>) -> String {
    began(w, room, 2 * HOUR, keep_millis).await
}

/// An hour long, and it began so long ago.
async fn began(w: &World, room: &str, ago: i64, keep_millis: Option<i64>) -> String {
    let id = format!("meeting_{}", uuid::Uuid::new_v4().simple());
    let fields = MeetingFields { title: "Plan the field".into(), note: "Sow rye.".into(), starts_at_millis: now() - ago, length_minutes: 60, voice_channel_id: None, asked_user_ids: vec![w.milo], keep_millis };
    w.state.wdb.create_meeting(room, &id, fields, w.hana).await.unwrap();
    format!("/meetings/{room}/{id}")
}

async fn with_past(w: &World, room: &str, who: &str) -> Vec<Value> {
    let (status, all) = w.call(Method::GET, &format!("/meetings/{room}?past=true"), who, Value::Null).await;
    assert_eq!(status, 200, "{all}");
    all["meetings"].as_array().unwrap().clone()
}

#[tokio::test]
async fn whoever_makes_it_says_how_long_it_is_kept_and_can_throw_it_away() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let kept = |row: &Value| row["keepMillis"].as_i64().map(|millis| millis / DAY);

    // Nobody said: exactly as the room does it.
    for (label, millis) in [("5s", json!(5000)), ("24h", json!(DAY)), ("30d", json!(30 * DAY)), ("forever", Value::Null)] {
        w.state.wdb.set_keep_time(&room, label, &[], 1).await.unwrap();
        let row = asked(&w, &room, &hana, json!({})).await;
        assert_eq!(row["keepMillis"], millis, "{label}");
        let (_, row) = change(&w, &hana, &row, json!({"title": "Fields"})).await;
        assert_eq!(row["keepMillis"], millis, "{label}, renamed");
    }
    let row = asked(&w, &room, &hana, json!({"keepFor": "3d"})).await;
    assert_eq!(kept(&row), Some(3));
    let (_, row) = change(&w, &hana, &row, json!({"title": "Fields"})).await;
    assert_eq!(kept(&row), Some(3), "another word leaves it alone");
    let (_, row) = change(&w, &hana, &row, json!({"keepFor": "forever"})).await;
    assert_eq!(kept(&row), None);
    for wrong in ["live", "5s", "366d", "90m", "", "soon", "99999999999999999999d"] {
        assert_eq!(ask(&w, &room, &hana, json!({"keepFor": wrong})).await.0, 400, "{wrong}");
    }
    assert_eq!(w.call(Method::DELETE, &at(&row), &hana, Value::Null).await.0, 400, "those who come would not hear of it");

    // One that runs is not made shorter than it has lasted: that would be cancelling without a word.
    began(&w, &room, 10 * MINUTE, None).await;
    let runs = seen(&w, &room, &hana).await.into_iter().find(|row| row["title"] == "Plan the field").unwrap();
    assert_eq!(change(&w, &hana, &runs, json!({"lengthMinutes": 5})).await.0, 400);
    assert_eq!(change(&w, &hana, &runs, json!({"lengthMinutes": 30})).await.0, 200);

    // Its time is up: nobody finds it, whichever way they ask.
    let room = w.room("Shed", ChannelKind::Text, &[w.hana, w.milo]).await;
    let old = was(&w, &room, Some(HOUR / 2)).await;
    let stays = was(&w, &room, Some(DAY)).await;
    assert_eq!(with_past(&w, &room, &milo).await.len(), 1);
    assert_eq!(everywhere(&w, &milo).await.iter().filter(|row| row["channelId"] == json!(room)).count(), 1);
    assert_eq!(w.call(Method::POST, &format!("{old}/keep"), &hana, json!({"keepFor": "forever"})).await.0, 404, "too late");

    // Over, and still there: longer, then away. It ended an hour ago, so an hour would be gone at once.
    assert_eq!(w.call(Method::POST, &format!("{stays}/keep"), &hana, json!({"keepFor": "1h"})).await.0, 400, "nobody loses it by surprise");
    assert_eq!(w.call(Method::POST, &format!("{stays}/keep"), &milo, json!({"keepFor": "1h"})).await.0, 403);
    let (status, row) = w.call(Method::POST, &format!("{stays}/keep"), &hana, json!({"keepFor": "30d"})).await;
    assert_eq!((status, kept(&row)), (200, Some(30)));
    assert_eq!(w.call(Method::DELETE, &stays, &milo, Value::Null).await.0, 403);
    assert_eq!(w.call(Method::DELETE, &stays, &hana, Value::Null).await.0, 200);
    let w = w.restart().await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    assert!(with_past(&w, &room, &milo).await.is_empty() && everywhere(&w, &milo).await.iter().all(|row| row["channelId"] != json!(room)));
    assert_eq!(w.call(Method::DELETE, &stays, &hana, Value::Null).await.0, 404);
    // The request that made it, sent once more by a device that was away, brings nothing back.
    let operation = stays.rsplit('_').next().unwrap();
    assert_eq!(ask(&w, &room, &hana, json!({"operationId": operation})).await.0, 404);
}

/// Every file below `folder` with this text in it.
fn files_with(folder: &std::path::Path, text: &str) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_with(&path, text));
        } else if std::fs::read(&path).unwrap().windows(text.len()).any(|piece| piece == text.as_bytes()) {
            found.push(path);
        }
    }
    found
}

/// The server answers a press only when the words have left the disk.
#[tokio::test]
async fn thrown_away_it_is_in_no_file_of_the_server() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let (hana, said) = (w.person(w.hana), ["Turnip harvest", "Bring the wheelbarrow."]);
    let id = format!("meeting_{}", uuid::Uuid::new_v4().simple());
    let fields = MeetingFields {
        title: said[0].into(),
        note: said[1].into(),
        starts_at_millis: now() - 2 * HOUR,
        length_minutes: 60,
        voice_channel_id: None,
        asked_user_ids: vec![],
        keep_millis: None,
    };
    w.state.wdb.create_meeting(&room, &id, fields, w.hana).await.unwrap();
    was(&w, &room, None).await;
    let found = |text: &str| files_with(w.dir.path(), text);
    assert!(said.iter().all(|text| !found(text).is_empty()), "the test can find it");
    assert_eq!(w.call(Method::DELETE, &format!("/meetings/{room}/{id}"), &hana, Value::Null).await.0, 200);
    for text in said {
        assert_eq!(found(text), Vec::<std::path::PathBuf>::new(), "{text}");
    }
    assert!(!found("Plan the field").is_empty(), "the other one stays");
}

/// Nobody has to press anything: what ran out leaves the disk by itself.
#[tokio::test]
async fn when_its_time_is_up_it_is_in_no_file_of_the_server() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let other = w.room("Shed", ChannelKind::Text, &[w.hana, w.milo]).await;
    let found = |text: &str| files_with(w.dir.path(), text).len();
    let make = async |room: &str, title: &str, keep: Option<i64>| {
        let id = format!("meeting_{}", uuid::Uuid::new_v4().simple());
        let fields = MeetingFields { title: title.into(), note: format!("{title}, the note"), starts_at_millis: now() - 2 * HOUR, length_minutes: 60, voice_channel_id: None, asked_user_ids: vec![w.milo], keep_millis: keep };
        w.state.wdb.create_meeting(room, &id, fields, w.hana).await.unwrap();
        id
    };
    // It ended an hour ago.
    let up = make(&room, "Turnip harvest", Some(HOUR / 2)).await;
    make(&other, "Milk run", Some(HOUR / 2)).await;
    make(&room, "Rye harvest", Some(2 * HOUR)).await;
    make(&room, "Barn dance", None).await;
    let longer = make(&room, "Cheese tasting", Some(2 * HOUR)).await;
    let titles = ["Turnip harvest", "Milk run", "Rye harvest", "Barn dance", "Cheese tasting"];
    assert!(titles.iter().all(|title| found(title) > 0), "the test can find them");
    let left = || titles.iter().filter(|title| found(title) > 0).copied().collect::<Vec<_>>();

    assert!(w.state.wdb.erase_ended_meetings(now()).await.unwrap());
    assert_eq!(left(), ["Rye harvest", "Barn dance", "Cheese tasting"]);
    assert!(!w.state.wdb.erase_ended_meetings(now()).await.unwrap(), "nothing is due, so it does not look");
    let hana = w.person(w.hana);
    assert_eq!(w.call(Method::POST, &format!("/meetings/{room}/{up}/keep"), &hana, json!({"keepFor": "forever"})).await.0, 404);

    // Kept for longer before it ran out, and the next one's moment is not forgotten over that.
    assert_eq!(w.call(Method::POST, &format!("/meetings/{room}/{longer}/keep"), &hana, json!({"keepFor": "30d"})).await.0, 200);
    assert!(!w.state.wdb.erase_ended_meetings(now() + HOUR - MINUTE).await.unwrap());
    assert_eq!(left(), ["Rye harvest", "Barn dance", "Cheese tasting"]);
    assert!(w.state.wdb.erase_ended_meetings(now() + HOUR + MINUTE).await.unwrap());
    assert_eq!(left(), ["Barn dance", "Cheese tasting"]);

    // A device that was away sends the request that made it once more.
    let operation = up.strip_prefix("meeting_").unwrap().to_string();
    let w = w.restart().await;
    let hana = w.person(w.hana);
    assert_eq!(ask(&w, &room, &hana, json!({"operationId": operation})).await.0, 404);
    assert_eq!(with_past(&w, &room, &hana).await.len(), 2);
}

/// More answers than one change takes, and a month later its number.
#[tokio::test]
async fn a_big_meeting_goes_whole_and_later_its_number() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana]).await;
    let row = asked(&w, &room, &w.person(w.hana), json!({"keepFor": "1h"})).await;
    let id = row["meetingId"].as_str().unwrap();
    for user_id in 1000..1150 {
        let answer = MeetingAnswer { user_id, coming: Coming::Yes, late_minutes: 0, at_millis: 0, first_at_millis: 0, for_move: 0 };
        w.state.wdb.answer_meeting(&room, id, answer).await.unwrap();
    }
    let rows = || ["meetings", "meeting_answers"].map(|table| w.state.wdb.engine().projection_state().index_len(table).unwrap());
    assert_eq!(rows(), [1, 151]);
    let up = now() + 5 * HOUR;
    assert!(w.state.wdb.erase_ended_meetings(up).await.unwrap());
    assert_eq!(rows(), [1, 0]);
    assert!(!w.state.wdb.erase_ended_meetings(up + 30 * DAY - 1).await.unwrap());
    assert_eq!(rows(), [1, 0]);
    assert!(w.state.wdb.erase_ended_meetings(up + 30 * DAY).await.unwrap());
    assert_eq!(rows(), [0, 0]);
    assert!(!w.state.wdb.erase_ended_meetings(up + 60 * DAY).await.unwrap());
}

#[tokio::test]
async fn only_people_of_the_room_and_not_in_private_chats() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana]).await;
    let secret = w.state.wdb.create_channel("Shed", ChannelKind::Text, w.hana, true).await.unwrap();
    w.join(&secret, w.hana).await;
    let (hana, milo) = (w.person(w.hana), w.person(w.milo));
    let row = asked(&w, &secret, &hana, json!({})).await;
    for (method, path, body) in [
        (Method::GET, format!("/meetings/{secret}"), Value::Null),
        (Method::POST, format!("/meetings/{secret}"), json!({"operationId": uuid::Uuid::new_v4(), "title": "Hi", "startsAtMillis": now() + HOUR, "lengthMinutes": 30})),
        (Method::POST, format!("{}/answer", at(&row)), json!({"coming": "yes", "forMove": row["moves"]})),
        (Method::POST, format!("{}/cancel", at(&row)), json!({"expectedRevision": 1})),
        (Method::PUT, at(&row), json!({"expectedRevision": 1, "title": "Hi", "startsAtMillis": now() + HOUR, "lengthMinutes": 30})),
        (Method::GET, format!("/meetings/{secret}/people"), Value::Null),
    ] {
        let status = w.call(method, &path, &milo, body).await.0;
        assert!(status == 403 || status == 404, "{path}: {status}");
    }
    assert_eq!(ask(&w, &room, &hana, json!({"askedUserIds": [w.milo]})).await.0, 400, "not in this room");

    // Somebody who left is not told about it any more.
    assert!(everywhere(&w, &milo).await.is_empty());
    w.join(&secret, w.milo).await;
    answer(&w, &milo, &row, "yes", json!({})).await;
    assert_eq!(everywhere(&w, &milo).await.len(), 1);
    w.leave(&secret, w.milo).await;
    assert!(everywhere(&w, &milo).await.is_empty());

    let bot = w.bot("ai", &[&room]).await;
    assert_eq!(ask(&w, &room, &bot.key, json!({})).await.0, 403);
    assert_eq!(w.call(Method::GET, &format!("/meetings/{room}"), &bot.key, Value::Null).await.0, 403);
    w.open_to_guests().await;
    let guest = w.guest("visitor", &room).await;
    let open = asked(&w, &room, &hana, json!({})).await;
    assert_eq!(ask(&w, &room, &w.as_guest(guest), json!({})).await.0, 403);
    assert_eq!(answer(&w, &w.as_guest(guest), &open, "yes", json!({})).await.0, 200);

    let private = w.room("us two", ChannelKind::GroupDm, &[w.hana, w.milo]).await;
    assert_eq!(ask(&w, &private, &hana, json!({})).await.0, 400);
}

#[tokio::test]
async fn times_lengths_and_places_that_make_no_sense_are_refused() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    // Neither of them has ever been in it. It is in their list, and a press lets them in.
    let shed = w.state.wdb.create_channel("Shed", ChannelKind::Voice, w.owner, false).await.unwrap();
    let hana = w.person(w.hana);
    for wrong in [
        json!({"title": "  "}),
        json!({"title": "x".repeat(121)}),
        json!({"lengthMinutes": 0}),
        json!({"lengthMinutes": 1441}),
        json!({"startsAtMillis": now() - HOUR}),
        json!({"startsAtMillis": i64::MAX}),
        json!({"voiceChannelId": room}),
        json!({"operationId": "no"}),
    ] {
        assert_eq!(ask(&w, &room, &hana, wrong.clone()).await.0, 400, "{wrong}");
    }
    let row = asked(&w, &room, &hana, json!({"voiceChannelId": shed})).await;
    assert_eq!(row["voiceChannelId"], json!(shed));
    let milo = w.person(w.milo);
    assert_eq!(seen(&w, &room, &milo).await[0]["voiceChannelId"], json!(shed));
    w.state.get_blacklist().await.unwrap().restrict_channel(&shed, w.milo as i64, "test", None).await.unwrap();
    assert_eq!(seen(&w, &room, &milo).await[0]["voiceChannelId"], Value::Null, "a room that is closed to them");
    assert_eq!(ask(&w, &room, &milo, json!({"voiceChannelId": shed})).await.0, 400);
    for _ in 1..20 {
        let row = asked(&w, &room, &hana, json!({})).await;
        cancel(&w, &hana, &row).await;
        assert_eq!(w.call(Method::DELETE, &at(&row), &hana, Value::Null).await.0, 400, "somebody may not have heard yet");
    }
    assert_eq!(ask(&w, &room, &hana, json!({})).await.0, 429, "cancelling makes no room for more");

    // Nor does one that is over as soon as it is made, or one that was thrown away.
    let yard = w.room("Yard", ChannelKind::Text, &[w.hana, w.milo]).await;
    for _ in 0..20 {
        let old = was(&w, &yard, None).await;
        assert_eq!(w.call(Method::DELETE, &old, &hana, Value::Null).await.0, 200);
    }
    assert_eq!(ask(&w, &yard, &hana, json!({})).await.0, 429);

    // A room that keeps nothing has none.
    let live = w.room("Now", ChannelKind::Text, &[w.hana]).await;
    w.state.wdb.set_keep_time(&live, "live", &[], 1).await.unwrap();
    assert_eq!(ask(&w, &live, &hana, json!({})).await.0, 400);
}

#[tokio::test]
async fn it_knocks_once_ten_minutes_before_and_late_after_a_pause() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    let hana = w.person(w.hana);
    let row = asked(&w, &room, &hana, json!({})).await;
    let gone = asked(&w, &room, &hana, json!({})).await;
    cancel(&w, &hana, &gone).await;
    let id = row["meetingId"].as_str().unwrap().to_owned();
    let start = row["startsAtMillis"].as_i64().unwrap();
    assert!(look(&w.state, start - 10 * MINUTE - 1).await.is_empty());
    answer(&w, &w.person(w.milo), &row, "maybe", json!({})).await;
    let due = meeting_knocks::look(&w.state, start - 10 * MINUTE).await;
    assert_eq!(due.iter().map(|one| (one.meeting_id.clone(), meeting_knocks::to_knock_for(one))).collect::<Vec<_>>(), [(id.clone(), vec![w.hana, w.milo])]);
    assert!(look(&w.state, start - 9 * MINUTE).await.is_empty());

    // Moved: it knocks again, for the new time. The server was off then.
    let (_, moved) = change(&w, &hana, &row, json!({"startsAtMillis": start + HOUR})).await;
    assert!(look(&w.state, start).await.is_empty());
    let w = w.restart().await;
    let due = meeting_knocks::look(&w.state, start + HOUR + 4 * MINUTE).await;
    assert_eq!(due.iter().map(|one| (one.meeting_id.clone(), meeting_knocks::to_knock_for(one))).collect::<Vec<_>>(), [(id, vec![w.hana])], "who had answered for the old time is not knocked for");
    let w = w.restart().await;
    assert!(look(&w.state, start + HOUR + 5 * MINUTE).await.is_empty(), "not once more after another restart");
    assert_eq!(moved["knockedForMillis"], Value::Null);

    // Over: nobody needs to hear of it. Made right before: whoever made it knows.
    let hana = w.person(w.hana);
    let late = asked(&w, &room, &hana, json!({})).await;
    assert!(look(&w.state, late["startsAtMillis"].as_i64().unwrap() + HOUR).await.is_empty());
    let soon = asked(&w, &room, &hana, json!({"startsAtMillis": now() + 5 * MINUTE})).await;
    assert!(!look(&w.state, now() + 5 * MINUTE).await.contains(&soon["meetingId"].as_str().unwrap().to_owned()));
}

#[tokio::test]
async fn an_announcement_room_takes_answers_from_everybody_and_meetings_from_staff() {
    let w = world().await;
    let room = w.room("News", ChannelKind::Announcement, &[w.hana, w.moderator]).await;
    assert_eq!(ask(&w, &room, &w.person(w.hana), json!({})).await.0, 403);
    let row = asked(&w, &room, &w.person(w.moderator), json!({})).await;
    assert_eq!(answer(&w, &w.person(w.hana), &row, "yes", json!({})).await.0, 200);
}
