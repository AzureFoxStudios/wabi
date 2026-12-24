//! Owner's answer 42: everyone is signed out after an older backup is
//! restored, wherever the server takes its sign-in key from.
//!
//! The standard deployment (`scripts/launch.sh` writes `JWT_SECRET` into
//! `.env`, and docker-compose loads it) signs tokens with the environment key,
//! not `data/jwt_secret`. A new file key alone therefore changes nothing there.
//! These tests run the real `wabi-server` and `wabi-instance-snapshot`
//! binaries with `WABI_JWT_KEY` set and unchanged across the restore, and
//! check that access and refresh tokens from before the backup get 401 on the
//! restored server, that people can sign in again, and that the sign-out
//! happens once, not at every start.
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use wabi_server::instance_archive::RESTORE_SIGN_OUT_MARKER;

/// The environment key, the same before and after every restore here.
const ENV_KEY: &str = "restore-sign-out-fixture-environment-key-0123456789abcdef";
/// The key file the backup carries. A restore must replace it.
const OLD_FILE_KEY: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER: (&str, &str) = ("restore_owner", "Owner-Passphrase-2026");

struct Server {
    child: Child,
    origin: String,
    log: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

impl Server {
    async fn start(data: &Path) -> Server {
        let log = data.with_extension(format!("{}.stderr.log", uuid::Uuid::new_v4().simple()));
        let stderr = std::fs::File::create(&log).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_wabi-server"))
            .env_clear()
            .env("WABI_JWT_KEY", ENV_KEY)
            .current_dir(data.parent().unwrap())
            .arg("--data-dir")
            .arg(data)
            .args(["--host", "127.0.0.1", "--port", "0", "--print-bound-address"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr))
            .spawn()
            .expect("start wabi-server");
        let stdout = child.stdout.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut sender = Some(sender);
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(record) = serde_json::from_str::<Value>(&line) {
                    if record["event"] == "wabi-listener-bound" {
                        if let Some(sender) = sender.take() {
                            let _ = sender.send(record["address"].as_str().unwrap().to_string());
                        }
                    }
                }
            }
        });
        let address = receiver
            .recv_timeout(Duration::from_secs(60))
            .unwrap_or_else(|_| {
                panic!("no listener address: {}", std::fs::read_to_string(&log).unwrap_or_default())
            });
        let mut server = Server { child, origin: format!("http://{address}"), log };
        server.wait_ready().await;
        server
    }

    async fn wait_ready(&mut self) {
        let client = Client::new();
        let deadline = Instant::now() + Duration::from_secs(120);
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!(
                    "wabi-server exited before readiness ({status}): {}",
                    std::fs::read_to_string(&self.log).unwrap_or_default()
                );
            }
            if let Ok(response) = client.get(format!("{}/readyz", self.origin)).send().await {
                if response.status().is_success() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("wabi-server did not become ready");
    }

    fn stop(mut self) {
        unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGINT) };
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(status.success(), "wabi-server did not stop cleanly: {status}");
                return;
            }
            assert!(Instant::now() < deadline, "wabi-server did not stop after Ctrl+C");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    async fn call(&self, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = Client::new().request(method, format!("{}/api{path}", self.origin));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }
}

struct Tokens {
    access: String,
    refresh: String,
}

fn tokens(auth: &Value) -> Tokens {
    Tokens {
        access: auth["accessToken"].as_str().expect("access token").to_string(),
        refresh: auth["refreshToken"].as_str().expect("refresh token").to_string(),
    }
}

fn snapshot(args: &[&std::ffi::OsStr]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_wabi-instance-snapshot"))
        .env_clear()
        // The restoring shell can see the same key; that changes nothing.
        .env("WABI_JWT_KEY", ENV_KEY)
        .args(args)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        output.status.success(),
        "wabi-instance-snapshot {args:?}: {stdout} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    stdout
}

fn cp_a(source: &Path, destination: &Path) {
    let status = Command::new("cp").arg("-a").arg(source).arg(destination).status().unwrap();
    assert!(status.success());
}

/// A running Authority with an owner whose sign-in predates the backup.
async fn original(root: &Path) -> (PathBuf, Tokens) {
    let data = root.join("original/data");
    std::fs::create_dir_all(&data).unwrap();
    // An older file key from before the operator set WABI_JWT_KEY; the
    // snapshot tool needs the file, the server ignores it while the
    // environment key is set.
    std::fs::write(data.join("jwt_secret"), OLD_FILE_KEY).unwrap();
    let server = Server::start(&data).await;
    let (status, auth) = server
        .call(Method::POST, "/auth/register", None,
            Some(json!({ "username": OWNER.0, "password": OWNER.1 })))
        .await;
    assert!(status.is_success(), "register: {status} {auth}");
    let before = tokens(&auth);
    let (status, me) = server.call(Method::GET, "/user/me", Some(&before.access), None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    server.stop();
    (data, before)
}

/// On the restored data: the old access and refresh tokens get 401, the
/// marker is gone once the server serves, the owner signs in again, and a
/// later restart does not sign them out a second time.
async fn assert_signed_out_once(data: &Path, before: &Tokens) {
    let key = std::fs::read_to_string(data.join("jwt_secret")).unwrap();
    // Not assert_eq: a failure must not print a key.
    assert!(key != OLD_FILE_KEY, "the restored data still has the backup's sign-in key");
    assert!(
        key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "the new sign-in key is not 64 lowercase hex characters"
    );
    let server = Server::start(data).await;
    assert!(
        std::fs::symlink_metadata(data.join(RESTORE_SIGN_OUT_MARKER)).is_err(),
        "the sign-out marker is removed once it was applied"
    );
    let (status, body) = server.call(Method::GET, "/user/me", Some(&before.access), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED,
        "an access token from before the backup still works on the restored server: {body}");
    let (status, body) = server
        .call(Method::POST, "/auth/refresh", None, Some(json!({ "refreshToken": before.refresh })))
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED,
        "a refresh token from before the backup still works on the restored server: {body}");
    let (status, auth) = server
        .call(Method::POST, "/auth/login", None,
            Some(json!({ "username": OWNER.0, "password": OWNER.1 })))
        .await;
    assert!(status.is_success(), "login after restore: {status} {auth}");
    let after = tokens(&auth);
    let (status, me) = server.call(Method::GET, "/user/me", Some(&after.access), None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    server.stop();
    let again = Server::start(data).await;
    let (status, me) = again.call(Method::GET, "/user/me", Some(&after.access), None).await;
    assert_eq!(status, StatusCode::OK, "a later restart must not sign everyone out again: {me}");
    let (status, refreshed) = again
        .call(Method::POST, "/auth/refresh", None, Some(json!({ "refreshToken": after.refresh })))
        .await;
    assert!(status.is_success(), "{status} {refreshed}");
    again.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plain_restore_signs_everyone_out_with_an_unchanged_environment_key() {
    let root = tempfile::tempdir().unwrap();
    let (data, before) = original(root.path()).await;
    let identity = root.path().join("recovery.agekey");
    let keygen = snapshot(&["keygen".as_ref(), "--identity-file".as_ref(), identity.as_os_str()]);
    let recipient = keygen
        .lines()
        .find_map(|line| line.strip_prefix("Recipient: ").map(str::to_string))
        .unwrap();
    let archive = root.path().join("backup.age");
    snapshot(&[
        "export".as_ref(), "--data-dir".as_ref(), data.as_os_str(),
        "--uploads-dir".as_ref(), data.join("uploads").as_os_str(),
        "--recipient".as_ref(), recipient.as_ref(), "--output".as_ref(), archive.as_os_str(),
    ]);
    let target = root.path().join("restored");
    snapshot(&[
        "restore".as_ref(), "--input".as_ref(), archive.as_os_str(),
        "--identity-file".as_ref(), identity.as_os_str(), "--target-root".as_ref(), target.as_os_str(),
    ]);
    assert_signed_out_once(&target.join("data"), &before).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copied_backup_with_a_rotated_key_signs_everyone_out_with_an_unchanged_environment_key() {
    let root = tempfile::tempdir().unwrap();
    let (data, before) = original(root.path()).await;
    let restored = root.path().join("copied");
    std::fs::create_dir_all(&restored).unwrap();
    cp_a(&data, &restored);
    let copy = restored.join("data");
    snapshot(&["rotate-signing-key".as_ref(), "--data-dir".as_ref(), copy.as_os_str()]);
    assert_signed_out_once(&copy, &before).await;
}

/// Everything the server wrote to its log file, which lies beside `data` here.
fn server_log(data: &Path) -> String {
    std::fs::read_dir(data.parent().unwrap().join("logs"))
        .unwrap()
        .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
        .collect()
}

/// A session token for the person `like` belongs to, signed with the server's own
/// key and made at `issued`.
fn token_made_at(like: &str, issued: i64) -> String {
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    let key = jsonwebtoken::DecodingKey::from_secret(ENV_KEY.as_bytes());
    let user_id = jsonwebtoken::decode::<Value>(like, &key, &validation).unwrap().claims["sub"].clone();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "sub": user_id, "username": OWNER.0, "is_guest": false,
            "iat": issued, "exp": (chrono::Utc::now().timestamp() + 7200).max(issued + 900),
            "jti": uuid::Uuid::new_v4().to_string(), "stepup": false, "token_type": "access",
        }),
        &jsonwebtoken::EncodingKey::from_secret(ENV_KEY.as_bytes()),
    )
    .unwrap()
}

/// What a person does after the restore: sign in, load the app, refresh, and
/// confirm the password. Nothing of it may wait for a clock.
async fn assert_sign_in_works(server: &Server) -> Tokens {
    let (status, auth) = server
        .call(Method::POST, "/auth/login", None,
            Some(json!({ "username": OWNER.0, "password": OWNER.1 })))
        .await;
    assert!(status.is_success(), "login: {status} {auth}");
    let fresh = tokens(&auth);
    let (status, me) = server.call(Method::GET, "/user/me", Some(&fresh.access), None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    let (status, body) = server
        .call(Method::POST, "/auth/stepup", Some(&fresh.access), Some(json!({ "password": OWNER.1 })))
        .await;
    assert!(status.is_success(), "confirm the password: {status} {body}");
    let (status, refreshed) = server
        .call(Method::POST, "/auth/refresh", None, Some(json!({ "refreshToken": fresh.refresh })))
        .await;
    assert!(status.is_success(), "refresh: {status} {refreshed}");
    let refreshed = tokens(&refreshed);
    let (status, me) = server.call(Method::GET, "/user/me", Some(&refreshed.access), None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    refreshed
}

/// The server's clock can be behind the restore (a small computer with no clock
/// battery), or the restoring machine's clock can be ahead. Either way every
/// sign-in made up to the restore's time ends, and a new one works at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_restore_time_ahead_of_the_clock_still_signs_out_later_sign_ins() {
    for ahead in [3600, 86_400] {
        let root = tempfile::tempdir().unwrap();
        let (data, before) = original(root.path()).await;
        let now = chrono::Utc::now().timestamp();
        let later = token_made_at(&before.access, now + ahead / 2);
        let control = token_made_at(&before.access, now + 2 * ahead);
        std::fs::write(
            data.join(RESTORE_SIGN_OUT_MARKER),
            format!("sign everyone out at the next start\nnot-before-unix-seconds: {}\n", now + ahead),
        )
        .unwrap();
        let server = Server::start(&data).await;
        assert!(std::fs::symlink_metadata(data.join(RESTORE_SIGN_OUT_MARKER)).is_err());
        for old in [&before.access, &later] {
            let (status, body) = server.call(Method::GET, "/user/me", Some(old), None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{ahead} s ahead: an old sign-in still works: {body}");
        }
        // The made-up tokens are otherwise good ones: only their time decides.
        let (status, body) = server.call(Method::GET, "/user/me", Some(&control), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let after = assert_sign_in_works(&server).await;
        server.stop();
        let log = server_log(&data);
        assert!(log.contains("ERROR") && log.contains("WABI_JWT_KEY if it is set"), "{log}");
        // A later start neither signs people out again nor needs the clock to catch up.
        let again = Server::start(&data).await;
        let (status, me) = again.call(Method::GET, "/user/me", Some(&after.access), None).await;
        assert_eq!(status, StatusCode::OK, "{me}");
        assert_sign_in_works(&again).await;
        again.stop();
    }
}

/// The same backup restored twice, the first time on a machine whose clock ran
/// ahead. What people did in between is not in the backup, so nothing in the
/// second copy names that first sign-out time; the sign-ins it gave must end all
/// the same. So must one made after a password change the backup does not know.
#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_from_an_earlier_restore_ends_with_the_next_one() {
    let root = tempfile::tempdir().unwrap();
    let (data, before) = original(root.path()).await;
    let marker = |ahead: i64| format!("sign everyone out at the next start\nnot-before-unix-seconds: {}\n",
        chrono::Utc::now().timestamp() + ahead);
    let copy = |name: &str, from: &Path| {
        let target = root.path().join(name);
        std::fs::create_dir_all(&target).unwrap();
        cp_a(from, &target);
        target.join("data")
    };
    let assert_ended = |server: Server, stale: Tokens| async move {
        let (status, body) = server.call(Method::GET, "/user/me", Some(&stale.access), None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        let (status, body) = server
            .call(Method::POST, "/auth/refresh", None, Some(json!({ "refreshToken": stale.refresh })))
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
        assert_sign_in_works(&server).await;
        server.stop();
    };
    let first = copy("first", &data);
    std::fs::write(first.join(RESTORE_SIGN_OUT_MARKER), marker(86_400)).unwrap();
    let server = Server::start(&first).await;
    let stale = assert_sign_in_works(&server).await;
    server.stop();
    let second = copy("second", &data);
    std::fs::write(second.join(RESTORE_SIGN_OUT_MARKER), marker(0)).unwrap();
    assert_ended(Server::start(&second).await, stale).await;
    drop(before);

    // A backup of the first copy, then a password change and a sign-in in it.
    let third = copy("third", &first);
    let server = Server::start(&first).await;
    let session = assert_sign_in_works(&server).await;
    let (status, body) = server
        .call(Method::POST, "/auth/change-password", Some(&session.access),
            Some(json!({ "currentPassword": OWNER.1, "newPassword": "Another-Passphrase-2026" })))
        .await;
    assert!(status.is_success(), "{status} {body}");
    let (status, auth) = server
        .call(Method::POST, "/auth/login", None,
            Some(json!({ "username": OWNER.0, "password": "Another-Passphrase-2026" })))
        .await;
    assert!(status.is_success(), "{status} {auth}");
    server.stop();
    std::fs::write(third.join(RESTORE_SIGN_OUT_MARKER), marker(0)).unwrap();
    assert_ended(Server::start(&third).await, tokens(&auth)).await;
}

/// Markers that say no usable time: the one line earlier builds write, an empty
/// file, and one from a machine whose clock was an hour behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_marker_without_a_later_time_signs_everyone_out_as_before() {
    let root = tempfile::tempdir().unwrap();
    let (data, before) = original(root.path()).await;
    let mut old = vec![before.access.clone()];
    let behind = format!("sign everyone out at the next start\nnot-before-unix-seconds: {}\n",
        chrono::Utc::now().timestamp() - 3600);
    for marker in ["sign everyone out at the next start\n", "", behind.as_str()] {
        std::fs::write(data.join(RESTORE_SIGN_OUT_MARKER), marker).unwrap();
        let server = Server::start(&data).await;
        for token in &old {
            let (status, body) = server.call(Method::GET, "/user/me", Some(token), None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{marker:?}: {body}");
        }
        old.push(assert_sign_in_works(&server).await.access);
        server.stop();
        let log = server_log(&data);
        assert!(log.contains("every account was signed out after a restore"), "{log}");
        assert!(!log.contains("clocks is wrong"), "{marker:?}: {log}");
    }
}

/// A plain restart, with no restore, signs nobody out.
#[tokio::test(flavor = "multi_thread")]
async fn a_restart_without_a_restore_keeps_every_sign_in() {
    let root = tempfile::tempdir().unwrap();
    let (data, before) = original(root.path()).await;
    let server = Server::start(&data).await;
    let (status, me) = server.call(Method::GET, "/user/me", Some(&before.access), None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    server.stop();
}

/// A restored live checkpoint keeps the checkpoint's sign-in key. The server
/// refuses to start on it, with an environment key too, says why, and leaves
/// the key and the marker as they are.
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_live_checkpoint_never_serves_with_its_old_sign_in_key() {
    let root = tempfile::tempdir().unwrap();
    let (data, _) = original(root.path()).await;
    let marker = data.join("wabidb/live-checkpoint-v1");
    std::fs::write(&marker, "inactive live checkpoint; promotion requires a separate verified protocol\n").unwrap();
    for environment_key in [Some(ENV_KEY), None] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_wabi-server"));
        command.env_clear();
        if let Some(key) = environment_key {
            command.env("WABI_JWT_KEY", key);
        }
        let output = command
            .current_dir(data.parent().unwrap())
            .arg("--data-dir")
            .arg(&data)
            .args(["--host", "127.0.0.1", "--port", "0", "--print-bound-address"])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let said = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        assert!(!output.status.success() && !said.contains("wabi-listener-bound"), "the server started: {said}");
        assert!(said.contains("old sign-in key"), "{said}");
        assert!(!said.contains(OLD_FILE_KEY) && !said.contains(ENV_KEY), "a key was printed");
        assert!(std::fs::read_to_string(data.join("jwt_secret")).unwrap() == OLD_FILE_KEY);
        assert!(marker.is_file() && !data.join(RESTORE_SIGN_OUT_MARKER).exists());
    }
}
