//! "When can you?": who asks, who answers, who sees whose hours, and that they are gone once
//! an hour is taken.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use base64::{engine::general_purpose::STANDARD, Engine};
use guardrail_world::{world, World};
use serde_json::{json, Value};
use wabidb::{
    domain::ChannelKind,
    engine::wabi_store::WabiStore,
    projections::{meeting_hours, meetings},
};

const HALF: i64 = 30 * 60_000;
const DAY: i64 = 48 * HALF;
const HALVES: usize = 7 * 48;

/// Tomorrow, on a full hour.
fn first() -> i64 {
    (chrono::Utc::now().timestamp_millis() / DAY + 1) * DAY
}

/// Free in these half hours.
fn free(halves: &[std::ops::Range<usize>]) -> String {
    let mut bytes = vec![0u8; HALVES.div_ceil(8)];
    for half in halves.iter().cloned().flatten() {
        bytes[half / 8] |= 1 << (half % 8);
    }
    STANDARD.encode(bytes)
}

fn with(mut body: Value, more: Value) -> Value {
    for (key, value) in more.as_object().unwrap() {
        body[key] = value.clone();
    }
    body
}

async fn ask(w: &World, room: &str, who: u64, more: Value) -> (u16, Value) {
    let body = json!({"operationId": uuid::Uuid::new_v4(), "title": "Plan the next field", "lengthMinutes": 60, "showsNames": true, "firstMillis": first(), "halves": HALVES});
    w.call(Method::POST, &format!("/meetings/{room}/questions"), &w.person(who), with(body, more)).await
}

async fn asked(w: &World, room: &str, who: u64, more: Value) -> Value {
    let (status, row) = ask(w, room, who, more).await;
    assert_eq!(status, 200, "{row}");
    row
}

fn at(row: &Value) -> String {
    format!("/meetings/{}/questions/{}", row["channelId"].as_str().unwrap(), row["meetingId"].as_str().unwrap())
}

async fn give(w: &World, row: &Value, who: u64, free: &str) -> (u16, Value) {
    w.call(Method::POST, &format!("{}/hours", at(row)), &w.person(who), json!({"free": free, "utcOffsetMinutes": 420})).await
}

async fn take(w: &World, row: &Value, who: u64, half: i64) -> (u16, Value) {
    w.call(Method::POST, &format!("{}/take", at(row)), &w.person(who), json!({"startsAtMillis": row["firstMillis"].as_i64().unwrap() + half * HALF})).await
}

async fn throw_away(w: &World, row: &Value, who: u64) -> u16 {
    w.call(Method::DELETE, &at(row), &w.person(who), Value::Null).await.0
}

/// What one reader is told of a room, and the same out of the list of every room.
async fn seen(w: &World, room: &str, who: u64) -> Vec<Value> {
    let person = w.person(who);
    let (status, one) = w.call(Method::GET, &format!("/meetings/{room}"), &person, Value::Null).await;
    assert_eq!(status, 200, "{one}");
    let (_, all) = w.call(Method::GET, "/meetings", &person, Value::Null).await;
    let here: Vec<Value> = all["questions"].as_array().unwrap().iter().filter(|row| row["channelId"] == json!(room)).cloned().collect();
    assert_eq!(one["questions"].as_array().unwrap(), &here);
    here
}

fn rows(w: &World) -> [usize; 2] {
    [meeting_hours::INDEX_NAME, meeting_hours::HOURS_INDEX].map(|table| w.state.wdb.engine().projection_state().index_len(table).unwrap())
}

fn is_in_a_file(folder: &std::path::Path, text: &str) -> bool {
    std::fs::read_dir(folder).unwrap().any(|entry| {
        let path = entry.unwrap().path();
        if path.is_dir() { is_in_a_file(&path, text) } else { std::fs::read(&path).unwrap().windows(text.len()).any(|piece| piece == text.as_bytes()) }
    })
}

#[tokio::test]
async fn everybody_marks_and_whoever_asked_takes_an_hour() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo, w.moderator]).await;
    let row = asked(&w, &room, w.hana, json!({"askedUserIds": [w.milo], "note": "Bring the wheelbarrow.", "keepFor": "3d"})).await;
    assert_eq!((&row["mayTake"], &row["mine"], &row["answered"]), (&json!(true), &Value::Null, &json!(0)));
    assert_eq!((&row["missing"], &row["waitsFor"]), (&json!(1), &json!([w.milo])));
    // Its number is kept for the meeting it becomes.
    let operation = row["meetingId"].as_str().unwrap().strip_prefix("meeting_").unwrap().to_owned();
    for who in [w.hana, w.milo] {
        let taken = json!({"operationId": operation, "title": "Another", "startsAtMillis": first(), "lengthMinutes": 60});
        assert_eq!(w.call(Method::POST, &format!("/meetings/{room}"), &w.person(who), taken).await.0, 409);
    }
    let (hana, milo) = (free(&[40..44, 90..96]), free(&[41..46]));
    assert_eq!(give(&w, &row, w.hana, &hana).await.0, 200);
    let (status, told) = give(&w, &row, w.milo, &milo).await;
    assert_eq!((status, &told["mine"], &told["mayTake"], &told["missing"]), (200, &json!(milo), &json!(false), &json!(0)));
    assert_eq!(told["hours"].as_array().unwrap().iter().map(|one| one["userId"].as_u64().unwrap()).collect::<Vec<_>>(), [w.hana, w.milo]);

    for (who, half, status) in [(w.milo, 41, 403), (w.moderator, 41, 403), (w.hana, -2, 400), (w.hana, HALVES as i64 - 1, 400)] {
        assert_eq!(take(&w, &row, who, half).await.0, status, "{who} {half}");
    }
    let odd = json!({"startsAtMillis": row["firstMillis"].as_i64().unwrap() + 60_000});
    assert_eq!(w.call(Method::POST, &format!("{}/take", at(&row)), &w.person(w.hana), odd).await.0, 400);
    assert!([&hana, &milo].iter().all(|text| is_in_a_file(w.dir.path(), text)), "the test can find them");

    let (status, meeting) = take(&w, &row, w.hana, 41).await;
    assert_eq!(status, 200, "{meeting}");
    assert_eq!((&meeting["meetingId"], &meeting["title"], &meeting["note"]), (&row["meetingId"], &json!("Plan the next field"), &json!("Bring the wheelbarrow.")));
    assert_eq!((meeting["startsAtMillis"].as_i64().unwrap(), meeting["keepMillis"].as_i64()), (first() + 41 * HALF, Some(3 * DAY)));
    // Whoever takes it comes; being free is no promise.
    assert_eq!(meeting["answers"].as_array().unwrap().iter().map(|one| one["userId"].as_u64().unwrap()).collect::<Vec<_>>(), [w.hana]);
    assert_eq!(meeting["askedUserIds"], json!([w.milo]));
    assert_eq!((rows(&w), seen(&w, &room, w.milo).await.len()), ([1, 0], 0));
    for text in [&hana, &milo] {
        assert!(!is_in_a_file(w.dir.path(), text), "when somebody was free is in no file any more");
    }
    // The same press once more, and one that comes too late.
    assert_eq!(take(&w, &row, w.hana, 90).await.1["startsAtMillis"], meeting["startsAtMillis"]);
    assert_eq!((give(&w, &row, w.milo, &milo).await.0, throw_away(&w, &row, w.hana).await), (404, 404));
    let w = w.restart().await;
    assert_eq!(ask(&w, &room, w.hana, json!({"operationId": operation})).await.0, 404);
    assert_eq!(rows(&w), [1, 0]);
}

/// Who stands in the meeting for having marked its hour, as one reader sees it.
async fn could(w: &World, room: &str, who: u64) -> Value {
    let (_, one) = w.call(Method::GET, &format!("/meetings/{room}"), &w.person(who), Value::Null).await;
    one["meetings"][0].get("couldUserIds").cloned().unwrap_or(json!([]))
}

#[tokio::test]
async fn who_marked_the_hour_stands_in_the_meeting_until_they_answer() {
    let w = world().await;
    for (names, moves) in [(true, json!({"startsAtMillis": first() + 50 * HALF})), (true, json!({"lengthMinutes": 90})), (true, json!({"askedUserIds": []})), (true, json!({"askedUserIds": [w.admin]})), (false, json!({}))] {
        let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo, w.admin, w.moderator, w.owner]).await;
        let row = asked(&w, &room, w.hana, json!({"askedUserIds": [w.milo, w.admin, w.moderator], "showsNames": names})).await;
        // The admin can at another time, and the moderator can, but has left since.
        for (who, halves) in [(w.hana, 40..44), (w.milo, 40..44), (w.admin, 41..44), (w.moderator, 40..44)] {
            assert_eq!(give(&w, &row, who, &free(&[halves])).await.0, 200);
        }
        w.leave(&room, w.moderator).await;
        let (status, meeting) = take(&w, &row, w.hana, 40).await;
        assert_eq!(status, 200, "{meeting}");
        if !names {
            assert!(meeting.get("couldUserIds").is_none(), "only how many was promised: {meeting}");
            assert_eq!(could(&w, &room, w.hana).await, json!([]));
            continue;
        }
        for who in [w.hana, w.milo, w.admin] {
            assert_eq!(could(&w, &room, who).await, json!([w.milo]));
        }
        assert_eq!(could(&w, &room, w.owner).await, json!([]), "who was not asked learns nobody's hours");
        let path = format!("/meetings/{room}/{}", meeting["meetingId"].as_str().unwrap());
        let change = |title: &str, more: Value| with(json!({"expectedRevision": 1, "title": title, "startsAtMillis": meeting["startsAtMillis"], "lengthMinutes": 60, "askedUserIds": [w.milo, w.admin]}), more);
        let (status, renamed) = w.call(Method::PUT, &path, &w.person(w.hana), change("Plan the last field", json!({}))).await;
        assert_eq!((status, &renamed["couldUserIds"]), (200, &json!([w.milo])), "{renamed}");
        let (status, other) = w.call(Method::PUT, &path, &w.person(w.hana), with(change("Plan the last field", json!({"expectedRevision": 2})), moves)).await;
        assert_eq!((status, other.get("couldUserIds")), (200, None), "{other}");
    }

    let room = w.room("Shed", ChannelKind::Text, &[w.hana, w.milo, w.moderator]).await;
    let row = asked(&w, &room, w.hana, json!({})).await;
    for who in [w.milo, w.moderator] {
        give(&w, &row, who, &free(&[40..44])).await;
    }
    let (_, meeting) = take(&w, &row, w.hana, 40).await;
    assert_eq!(meeting["couldUserIds"], json!([w.milo, w.moderator]), "also when the whole room was asked");
    w.leave(&room, w.moderator).await;
    assert_eq!(could(&w, &room, w.hana).await, json!([w.milo]), "who left since is not counted on");
    let answer = format!("/meetings/{room}/{}/answer", meeting["meetingId"].as_str().unwrap());
    assert_eq!(w.call(Method::POST, &answer, &w.person(w.milo), json!({"coming": "no", "forMove": 0})).await.0, 200);
    assert_eq!(could(&w, &room, w.hana).await, json!([]));
}

#[tokio::test]
async fn whose_hours_somebody_sees() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo, w.moderator]).await;
    let (evening, later) = (free(&[40..44]), free(&[42..48]));
    let named = asked(&w, &room, w.hana, json!({"askedUserIds": [w.milo]})).await;
    give(&w, &named, w.milo, &evening).await;
    // Who was not asked sees that there is a question, and nobody's hours, staff neither.
    let theirs = seen(&w, &room, w.moderator).await.remove(0);
    assert!(["hours", "counts", "answered", "mine"].iter().all(|key| theirs.get(key).is_none()), "{theirs}");
    assert_eq!((&theirs["mayAnswer"], &theirs["mayThrowAway"]), (&json!(false), &json!(true)));
    assert_eq!(give(&w, &named, w.moderator, &evening).await.0, 403);
    assert_eq!(throw_away(&w, &named, w.milo).await, 403);
    assert_eq!(throw_away(&w, &named, w.moderator).await, 200);
    assert_eq!(rows(&w), [1, 0]);

    // Only how many: whoever asked sees no names either, and everybody their own hours.
    let hidden = asked(&w, &room, w.hana, json!({"showsNames": false})).await;
    give(&w, &hidden, w.milo, &evening).await;
    give(&w, &hidden, w.moderator, &later).await;
    let mine = seen(&w, &room, w.hana).await.remove(0);
    assert!(mine.get("hours").is_none() && mine["mine"].is_null(), "{mine}");
    let counts: Vec<u64> = mine["counts"].as_array().unwrap().iter().map(|count| count.as_u64().unwrap()).collect();
    // For an hour both half hours have to be free.
    assert_eq!((counts.len(), &counts[39..48]), (HALVES, &[0, 1, 1, 2, 1, 1, 1, 1, 0][..]));
    assert_eq!(seen(&w, &room, w.milo).await[0]["mine"], json!(evening));
    assert!(!mine.to_string().contains(&evening));

    // Nobody waits for somebody who left.
    w.leave(&room, w.milo).await;
    assert_eq!(seen(&w, &room, w.hana).await[0]["answered"], json!(1));
    let waits = asked(&w, &room, w.hana, json!({"askedUserIds": [w.moderator], "showsNames": false})).await;
    assert_eq!((&waits["missing"], waits.get("waitsFor")), (&json!(1), None), "with names off nobody hears who is missing");
    w.leave(&room, w.moderator).await;
    let waits = seen(&w, &room, w.hana).await.into_iter().find(|row| row["meetingId"] == waits["meetingId"]).unwrap();
    assert_eq!(waits["missing"], json!(0));
}

#[tokio::test]
async fn what_is_refused() {
    let w = world().await;
    let room = w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await;
    for wrong in [
        json!({"halves": 0}),
        json!({"halves": 700}),
        json!({"halves": 1}),
        json!({"firstMillis": first() + 60_000}),
        json!({"firstMillis": first() - 5 * DAY}),
        json!({"firstMillis": first() + 30 * DAY}),
        json!({"title": " "}),
        json!({"lengthMinutes": 2}),
        json!({"operationId": "x"}),
        json!({"askedUserIds": [w.moderator]}),
        json!({"keepFor": "soon"}),
    ] {
        assert_eq!(ask(&w, &room, w.hana, wrong.clone()).await.0, 400, "{wrong}");
    }
    assert!(matches!(ask(&w, &room, w.moderator, json!({})).await.0, 403 | 404), "not in this room");
    let row = asked(&w, &room, w.hana, json!({})).await;
    for wrong in ["", "nothing readable", "AAAA", &STANDARD.encode([0u8; 43])] {
        assert_eq!(give(&w, &row, w.milo, wrong).await.0, 400, "{wrong}");
    }
    let far = json!({"free": free(&[]), "utcOffsetMinutes": 2000});
    assert_eq!(w.call(Method::POST, &format!("{}/hours", at(&row)), &w.person(w.milo), far).await.0, 400);
    // Marked without a signal and sent late: the later press counts.
    let (new, old) = (free(&[1..3]), free(&[5..9]));
    give(&w, &row, w.milo, &new).await;
    let late = json!({"free": old, "utcOffsetMinutes": 0, "pressedAgoMillis": 60_000});
    assert_eq!(w.call(Method::POST, &format!("{}/hours", at(&row)), &w.person(w.milo), late).await.1["mine"], json!(new));
    // None of them works: that is an answer too.
    assert_eq!(give(&w, &row, w.milo, &free(&[])).await.1["answered"], json!(1));
    assert_eq!(rows(&w), [1, 1]);
}

#[tokio::test]
async fn they_go_with_their_last_day_and_with_their_room() {
    let w = world().await;
    let (room, other) = (w.room("Farm game", ChannelKind::Text, &[w.hana, w.milo]).await, w.room("Shed", ChannelKind::Text, &[w.hana, w.milo]).await);
    for room in [&room, &other] {
        let row = asked(&w, room, w.hana, json!({})).await;
        for who in [w.hana, w.milo] {
            assert_eq!(give(&w, &row, who, &free(&[3..9])).await.0, 200);
        }
    }
    assert_eq!(rows(&w), [2, 4]);
    assert_eq!(w.call(Method::DELETE, &format!("/channels/{other}"), &w.person(w.owner), Value::Null).await.0, 200);
    assert_eq!(rows(&w), [1, 2]);

    let over = first() + HALVES as i64 * HALF;
    assert!(!w.state.wdb.erase_ended_meetings(over - 1).await.unwrap());
    assert!(w.state.wdb.erase_ended_meetings(over).await.unwrap());
    assert_eq!((rows(&w), seen(&w, &room, w.hana).await.len()), ([1, 0], 0));
    assert!(w.state.wdb.erase_ended_meetings(over + 30 * DAY).await.unwrap());
    assert_eq!(rows(&w), [0, 0]);
    assert_eq!(w.state.wdb.engine().projection_state().index_len(meetings::INDEX_NAME).unwrap(), 0);
}
