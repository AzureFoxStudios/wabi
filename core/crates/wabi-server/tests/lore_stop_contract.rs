//! What a stop of the server does to a Lore change that runs. The Lore program is a stand-in.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/stopped_server.rs"]
mod stopped_server;
use serde_json::{json, Value};
use std::{os::unix::fs::PermissionsExt, path::Path, time::Duration};
use stopped_server::Running;

/// Lore's program changes a whole project. Stopped halfway it leaves a file that nobody
/// put there, as far as the list of changes says.
#[tokio::test]
async fn a_stop_waits_for_the_lore_change_that_runs_and_begins_no_other() {
    let dir = tempfile::tempdir().unwrap();
    let (program, slow, lore) = (dir.path().join("lore-stand-in"), dir.path().join("slow"), dir.path().join("lore"));
    std::fs::write(&program, format!("#!/bin/sh\nif [ \"$1\" = \"--offline\" ]; then shift 2; fi\ncase \"$1\" in\n commit) sleep \"$(cat '{}' 2>/dev/null || echo 0)\"; printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n", slow.display())).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let settings: [(&str, &Path); 4] = [("WABI_LORE_ENABLED", Path::new("true")), ("WABI_LORE_MODE", Path::new("embedded")),
        ("WABI_LORE_BINARY_PATH", &program), ("WABI_LORE_DATA_DIR", &lore)];
    let mut s = Running::start_with(dir, &settings).await;
    let token = s.register().await["accessToken"].as_str().unwrap().to_owned();
    let http = reqwest::Client::new();
    let made: Value = http.post(s.url("/api/channels")).bearer_auth(&token).json(&json!({"name": "files", "channel_type": "lore"})).send().await.unwrap().json().await.unwrap();
    let id = made["id"].as_str().unwrap_or_else(|| panic!("{made}"));
    let base = format!("/api/addons/lore/repos/{}", i64::from_str_radix(id.strip_prefix("ch_").unwrap(), 16).unwrap());
    let put = |name: &str| {
        let request = http.put(s.url(&format!("{base}/files/{name}"))).bearer_auth(&token).body("words");
        tokio::spawn(async move { request.send().await.map(|answer| answer.status().as_u16()).ok() })
    };
    assert_eq!(put("quick.txt").await.unwrap(), Some(200));
    std::fs::write(&slow, "7").unwrap();
    let _running = put("running.txt");
    tokio::time::sleep(Duration::from_millis(700)).await;
    let _waiting = put("waiting.txt");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let took = s.stop().await;
    assert!(s.snapshot().is_file(), "no snapshot after {took:?}");
    std::fs::remove_file(&slow).unwrap();

    let dir = std::mem::replace(&mut s.dir, tempfile::tempdir().unwrap());
    let s = Running::start_with(dir, &settings).await;
    let told = http.get(s.url(&format!("{base}/changes"))).bearer_auth(&token).send().await.unwrap().text().await.unwrap();
    let files = http.get(s.url(&format!("{base}/files"))).bearer_auth(&token).send().await.unwrap().text().await.unwrap();
    assert!(told.contains("quick.txt") && told.contains("running.txt"), "not written down: {told}; there is {files}");
    assert!(!files.contains("waiting.txt") && !told.contains("waiting.txt"), "a change began during the stop: {files}");
}
