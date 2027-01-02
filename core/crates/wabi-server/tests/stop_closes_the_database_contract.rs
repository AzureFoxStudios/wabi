//! An ordinary stop closes the database, also with somebody connected or with a
//! client that never finishes its request, and it does not hang.
#![cfg(unix)]
#[path = "fixtures/stopped_server.rs"]
mod stopped_server;
use serde_json::{json, Value};
use std::{io::Write, net::TcpStream, time::Duration};
use stopped_server::Running;

#[tokio::test]
async fn the_database_is_closed_while_somebody_is_connected() {
    let mut s = Running::start().await;
    let token = s.register().await["accessToken"].as_str().unwrap().to_owned();
    let http = reqwest::Client::new();
    let open = http.get(s.url("/socket.io/?EIO=4&transport=polling")).send().await.unwrap().text().await.unwrap();
    let sid = serde_json::from_str::<Value>(open.strip_prefix('0').unwrap()).unwrap()["sid"].as_str().unwrap().to_owned();
    let path = s.url(&format!("/socket.io/?EIO=4&transport=polling&sid={sid}"));
    http.post(&path).body(format!("40{}", json!({"token": token}))).send().await.unwrap();
    // On a busy machine the server's ping ("2") can come before the answer to the sign-in.
    let mut answer = String::new();
    for _ in 0..10 {
        answer = http.get(&path).send().await.unwrap().text().await.unwrap();
        if answer.contains("\"sid\"") { break; }
        if answer.split('\u{1e}').any(|packet| packet == "2") { http.post(&path).body("3").send().await.unwrap(); }
    }
    assert!(answer.contains("\"sid\""), "{answer}");
    assert!(s.left_in_the_log() > 0, "nothing to close: this test sees nothing");
    let took = s.stop().await;
    assert_eq!(s.left_in_the_log(), 0, "not closed after {took:?}");
    assert!(took < Duration::from_secs(4), "{took:?}");
}

#[tokio::test]
async fn a_client_that_never_finishes_its_request_does_not_hold_the_stop() {
    let mut s = Running::start().await;
    s.register().await;
    let mut slow = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
    slow.write_all(b"POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let took = s.stop().await;
    assert_eq!(s.left_in_the_log(), 0, "not closed after {took:?}");
    assert!(took < Duration::from_secs(9), "a container is killed ten seconds after it was asked to stop: {took:?}");
}

/// The names of the settings files that close something are noted once a minute. One that
/// was made and lost sooner must be missed all the same.
#[tokio::test]
async fn a_stop_notes_the_settings_files_that_were_made_in_the_last_minute() {
    let mut s = Running::start().await;
    let token = s.register().await["accessToken"].as_str().unwrap().to_owned();
    let made = reqwest::Client::new().post(s.url("/api/channels")).bearer_auth(&token)
        .json(&json!({"name": "staff", "channel_type": "text", "min_role": "admin"})).send().await.unwrap();
    assert!(made.status().is_success());
    s.stop().await;
    let data = s.dir.path().join("data");
    assert!(data.join("server_center.json").is_file());
    let noted = std::fs::read_to_string(data.join("seen_files.json")).unwrap();
    assert!(noted.contains("server_center.json"), "{noted}");
}
