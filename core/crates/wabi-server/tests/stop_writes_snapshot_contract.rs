//! An ordinary stop writes the last snapshot, also with somebody connected or
//! with a client that never finishes its request, and it does not hang.
#![cfg(unix)]
use serde_json::{json, Value};
use std::{
    io::Write,
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Running {
    child: Child,
    port: u16,
    dir: tempfile::TempDir,
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Running {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let child = Command::new(env!("CARGO_BIN_EXE_wabi-server"))
            .args(["--host", "127.0.0.1", "--port", &port.to_string(), "--data-dir"]).arg(dir.path().join("data"))
            .current_dir(dir.path()).env_clear().env("PATH", std::env::var("PATH").unwrap_or_default()).env("WABI_LOG_DIR", dir.path().join("logs"))
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().unwrap();
        let running = Self { child, port, dir };
        for _ in 0..300 {
            if reqwest::get(running.url("/readyz")).await.is_ok_and(|answer| answer.status().is_success()) { return running; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the server did not get ready");
    }

    fn url(&self, path: &str) -> String { format!("http://127.0.0.1:{}{path}", self.port) }

    fn snapshot(&self) -> PathBuf { self.dir.path().join("data/wabidb/projections/snapshot.json") }

    async fn register(&self) -> Value {
        reqwest::Client::new().post(self.url("/api/auth/register")).json(&json!({"username": "one_person", "password": "Local-fixture-only-1!"}))
            .send().await.unwrap().json().await.unwrap()
    }

    /// Stop it as a service manager does. How long it took.
    async fn stop(&mut self) -> Duration {
        let _ = std::fs::remove_file(self.snapshot());
        let asked = Instant::now();
        assert!(Command::new("kill").args(["-TERM", &self.child.id().to_string()]).status().unwrap().success());
        while asked.elapsed() < Duration::from_secs(20) {
            if let Some(exit) = self.child.try_wait().unwrap() {
                assert!(exit.success(), "{exit}");
                return asked.elapsed();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the stop hangs");
    }
}

#[tokio::test]
async fn the_last_snapshot_is_written_while_somebody_is_connected() {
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
    let took = s.stop().await;
    assert!(s.snapshot().is_file(), "no snapshot after {took:?}");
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
    assert!(s.snapshot().is_file(), "no snapshot after {took:?}");
    assert!(took < Duration::from_secs(9), "a container is killed ten seconds after it was asked to stop: {took:?}");
}
