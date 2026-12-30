//! A real server program on a throwaway folder that is stopped as a service manager does it.
#![allow(dead_code)]
use serde_json::{json, Value};
use std::{
    net::TcpListener,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

pub struct Running {
    child: Child,
    pub port: u16,
    pub dir: tempfile::TempDir,
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Running {
    pub async fn start() -> Self {
        Self::start_with(tempfile::tempdir().unwrap(), &[]).await
    }

    pub async fn start_with(dir: tempfile::TempDir, settings: &[(&str, &std::path::Path)]) -> Self {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let child = Command::new(env!("CARGO_BIN_EXE_wabi-server"))
            .args(["--host", "127.0.0.1", "--port", &port.to_string(), "--data-dir"]).arg(dir.path().join("data"))
            .current_dir(dir.path()).env_clear().env("PATH", std::env::var("PATH").unwrap_or_default()).env("WABI_LOG_DIR", dir.path().join("logs"))
            .envs(settings.iter().copied())
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().unwrap();
        let running = Self { child, port, dir };
        for _ in 0..300 {
            if reqwest::get(running.url("/readyz")).await.is_ok_and(|answer| answer.status().is_success()) { return running; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the server did not get ready");
    }

    pub fn url(&self, path: &str) -> String { format!("http://127.0.0.1:{}{path}", self.port) }

    /// How many bytes are not in the database file yet, but only in its log.
    /// A database that was closed has no log.
    pub fn left_in_the_log(&self) -> u64 {
        std::fs::metadata(self.dir.path().join("data/wabidb/wabi.sqlite3-wal")).map_or(0, |log| log.len())
    }

    pub async fn register(&self) -> Value {
        reqwest::Client::new().post(self.url("/api/auth/register")).json(&json!({"username": "one_person", "password": "Local-fixture-only-1!"}))
            .send().await.unwrap().json().await.unwrap()
    }

    /// End it as a power cut does.
    pub fn kill(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
    }

    /// Stop it as a service manager does. How long it took.
    pub async fn stop(&mut self) -> Duration {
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
