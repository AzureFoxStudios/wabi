//! How long the room list on Settings › My AI takes, and how long a ban would wait for it.
//! Only by hand, on a release build:
//! `cargo test --release -p wabi-server --test member_ai_rooms_load -- --ignored --nocapture`
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::time::{Duration, Instant};

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::ai_spaces::{self, SpaceMode};
use wabidb::domain::ChannelKind;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement"]
async fn the_room_list_with_20_200_and_1000_rooms() {
    let w = world().await;
    // The settings of a server that has been used: reports, and who accepted the rules.
    let reports: Vec<Value> = (0..200).map(|n| json!({
        "id": format!("r{n}"), "source": "member", "channelId": "1", "messageId": "1", "messageSnapshot": "x".repeat(300), "messageWasDeleted": false,
        "authorUserId": 1, "authorUsername": "a", "reporterUserId": 2, "reporterUsername": "b", "reason": "spam", "comment": null,
        "createdAt": "2026-01-01T00:00:00Z", "status": "resolved", "assignedToUserId": null, "assignedToUsername": null, "resolution": null, "staffComments": [],
    })).collect();
    let accepted: serde_json::Map<String, Value> = (1..500).map(|n: i64| (n.to_string(), json!(1))).collect();
    std::fs::write(w.file("server_center.json"), json!({"reports": reports, "rulesAcknowledged": accepted}).to_string()).unwrap();
    let w = w.restart().await;
    let ai = ai_of(&w, w.hana, "robin", &[]).await;
    let mut rooms: Vec<String> = vec![];
    for wanted in [20, 200, 1000] {
        while rooms.len() < wanted {
            let n = rooms.len();
            let kind = if n % 10 == 9 { ChannelKind::Voice } else { ChannelKind::Text };
            let people: &[u64] = if n % 7 == 6 { &[] } else { &[w.hana] };
            let room = w.room(&format!("room-{n}"), kind, people).await;
            if n % 3 == 0 {
                w.join(&room, ai.id).await;
            }
            rooms.push(room);
        }
        // Every fifth room has a mark of its own, as a server that uses them would.
        for room in rooms.iter().step_by(5) {
            ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(room, &[], Some(SpaceMode::Human), w.owner as i64, 1)).unwrap();
        }
        let path = format!("/bot/member-ai/rooms?botUserId={}", ai.id);
        let key = w.person(w.hana);
        let ask = || w.call(Method::GET, &path, &key, Value::Null);
        let mut took = vec![];
        for _ in 0..7 {
            let start = Instant::now();
            let (status, answer) = ask().await;
            took.push(start.elapsed());
            assert_eq!(status, 200, "{answer}");
            assert!(answer["rooms"].as_array().unwrap().len() >= wanted, "{}", answer["rooms"].as_array().unwrap().len());
        }
        took.sort();
        // A ban takes the writer of this gate, and everybody after it waits for the ban.
        let mut waited = Duration::ZERO;
        for _ in 0..7 {
            let gate = w.state.membership_gate.clone();
            let ban = async {
                tokio::time::sleep(Duration::from_millis(1)).await;
                let start = Instant::now();
                drop(gate.write_owned().await);
                start.elapsed()
            };
            let (_, wait) = tokio::join!(ask(), tokio::spawn(ban));
            waited = waited.max(wait.unwrap());
        }
        println!("{wanted} rooms: usual {:?}, longest {:?}; a ban waited up to {waited:?}", took[3], took[6]);
    }
}
