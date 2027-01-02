//! The front door: a listener of its own for people who hold an invitation
//! and have no account yet.
//!
//! The members' listener lets in registered devices only, and it cannot say who
//! is calling. So whoever is invited dials another address. This door knows the
//! public halves of the keys that came with open invitations, and answers
//! nothing but what somebody needs who is joining (`joining_only`). It opens
//! with the first invitation that brings a key and shuts with the last.
//!
//! Two listeners also keep an invitation from disturbing anybody: a listener
//! takes a new list only by starting again, and every client has to dial anew
//! after that.

use super::*;
use tokio::io::{AsyncBufReadExt, BufReader};

/// An invitation's key, and the unix second its time is up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitedKey {
    pub public_key: String,
    pub ends_at: i64,
}

/// Names the keys that may come in now. Asked at every start of the door, when
/// one of them runs out, and after `invitations_changed`. An error shuts the
/// door, and it is asked again a little later.
pub type InvitedKeys =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = anyhow::Result<Vec<InvitedKey>>> + Send>> + Send + Sync>;

/// Where an invited friend dials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InvitedAddress {
    pub address: String,
    pub port: u16,
}

#[derive(Debug, Clone, Default)]
struct Door {
    /// The list the running listener was started with.
    allow: BTreeSet<String>,
    at: Option<InvitedAddress>,
    error: Option<String>,
}

pub(super) struct Invited {
    /// Marks what comes through this door, for the rest of the server.
    token: String,
    keys: std::sync::OnceLock<InvitedKeys>,
    wake: Notify,
    door: watch::Sender<Door>,
    /// Where the door was last open. Kept when it shuts: whoever came in through it
    /// checks with this that the members' address belongs to the same server.
    last: std::sync::Mutex<Option<String>>,
}

impl Invited {
    pub(super) fn new() -> Self {
        Self {
            token: new_token(),
            keys: std::sync::OnceLock::new(),
            wake: Notify::new(),
            door: watch::channel(Door::default()).0,
            last: std::sync::Mutex::default(),
        }
    }
}

impl Invited {
    pub(super) fn token(&self) -> &str {
        &self.token
    }
}

/// What the door lets through, compared as it is written: a path in any other
/// spelling, and every other path, is refused here and never reaches the server.
pub fn joining_only(method: &http::Method, path: &str) -> bool {
    let wanted = match path {
        "/api/setup/status" | "/api/public/launch-page" | "/api/addons/tailcat/connect" => {
            http::Method::GET
        }
        "/api/auth/register" | "/api/auth/login" | "/api/invites/look" | "/api/addons/tailcat/keys" => http::Method::POST,
        _ => return false,
    };
    // A page asks with OPTIONS first whether it may.
    *method == wanted || *method == http::Method::OPTIONS
}

/// How long the program may take to say its address.
const ADDRESS_WAIT: Duration = Duration::from_secs(15);
/// How long an invitation that is being made waits for the door. The first one
/// ever also waits for the door's own key. A request is given up after 30
/// seconds: by then the invitation has to be handed over or taken back.
const DOOR_WAIT: Duration = Duration::from_secs(20);

impl TailcatManager {
    /// Install what names the invitations' keys. Set once; without it the door
    /// never opens.
    pub fn set_invited_keys(&self, keys: InvitedKeys) {
        let _ = self.invited.keys.set(keys);
    }

    /// An invitation was made, ended or taken back.
    pub fn invitations_changed(&self) {
        self.invited.wake.notify_one();
    }

    /// Whether a request came through the front door.
    pub fn came_invited(&self, headers: &http::HeaderMap, peer: &SocketAddr) -> bool {
        peer.ip().is_loopback()
            && headers
                .get(forwarder::PIPE_AUTH_HEADER)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v == self.invited.token)
    }

    /// Waits until the door lets this key in, and says where to dial.
    pub async fn invited_address(&self, public_key: &str) -> anyhow::Result<InvitedAddress> {
        let key = device_key(public_key)?;
        let mut door = self.invited.door.subscribe();
        // What failed before this was asked says nothing about now.
        let mut before = true;
        let answer = tokio::time::timeout(DOOR_WAIT, async {
            loop {
                {
                    let now = door.borrow_and_update();
                    if let Some(at) = now.at.as_ref().filter(|_| now.allow.contains(&key)) {
                        return Ok(at.clone());
                    }
                    if let Some(error) = now.error.as_ref().filter(|_| !before) {
                        anyhow::bail!("{error}");
                    }
                }
                before = false;
                door.changed().await?;
            }
        });
        answer.await.map_err(|_| anyhow::anyhow!("the relay did not answer in time"))?
    }

    /// The address in this server's invitations, once one was made since it started.
    pub fn address_in_invitations(&self) -> Option<String> {
        self.invited.last.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// For the admin view: whether the door is open, and what is wrong with it.
    pub fn invited_status(&self) -> (bool, Option<String>) {
        let door = self.invited.door.borrow();
        (door.at.is_some(), door.error.clone())
    }

    /// Owns the door's listener and forwarder for as long as the server runs.
    pub(super) async fn invited_task(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        let mut failures = 0u32;
        while !*shutdown.borrow() {
            // What was asked for up to now is answered by what is read below.
            let result = match self.invited_now().await {
                Ok((allow, _)) if allow.is_empty() => {
                    self.invited.door.send_replace(Door::default());
                    failures = 0;
                    tokio::select! {
                        _ = self.invited.wake.notified() => {}
                        _ = shutdown.changed() => {}
                    }
                    continue;
                }
                Ok((allow, until)) => self.keep_door(&allow, until, &mut failures, &mut shutdown).await,
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                let delay = Duration::from_secs((1u64 << failures.min(5)).min(30));
                // A list that stays damaged stands like this for days.
                if failures <= 5 {
                    warn!("[tailcat] the door for invitations is shut ({error}); trying again in {delay:?}");
                }
                failures += 1;
                self.invited.door.send_replace(Door {
                    error: Some(error.to_string()),
                    ..Door::default()
                });
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = self.invited.wake.notified() => {}
                    _ = shutdown.changed() => {}
                }
            }
        }
        self.invited.door.send_replace(Door::default());
    }

    /// The keys that count now, and when the first of them runs out.
    async fn invited_now(&self) -> anyhow::Result<(BTreeSet<String>, i64)> {
        let Some(keys) = self.invited.keys.get() else {
            return Ok(Default::default());
        };
        if !self.inner.read().await.wanted {
            return Ok(Default::default());
        }
        let now = chrono::Utc::now().timestamp();
        let mut allow = BTreeSet::new();
        let mut until = i64::MAX;
        for key in keys().await?.into_iter().filter(|key| key.ends_at > now) {
            // Anything but a whole key would be another word of the program's own.
            let Ok(public_key) = device_key(&key.public_key) else { continue };
            allow.insert(public_key);
            until = until.min(key.ends_at);
        }
        Ok((allow, until))
    }

    /// Holds the door open for this list. Comes back without an error when the
    /// list may have changed or the server stops, with one when the door fell shut.
    async fn keep_door(
        self: &Arc<Self>,
        allow: &BTreeSet<String>,
        mut until: i64,
        failures: &mut u32,
        shutdown: &mut watch::Receiver<bool>,
    ) -> anyhow::Result<()> {
        let key = tokio::select! {
            key = self.listener_key("invited") => key?,
            _ = shutdown.changed() => return Ok(()),
        };
        let listeners = self.invited_listener().await?;
        let port = listeners[0].local_addr()?.port();
        let (stop, stopped) = watch::channel(false);
        let target = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.server_port);
        let token = self.invited.token.clone();
        let forwarder = tokio::spawn(forwarder::run_gated(listeners, target, token, Some(joining_only), Arc::default(), stopped));
        // Ends every open request with the door, whichever way this is left. The program
        // below is dropped before it, so the port is this server's for as long as that runs.
        let shut = Shut(stop);

        let list = allow.iter().cloned().collect::<Vec<_>>().join(",");
        let cmd = self.serve_command(&key, &list, port);
        let mut child = Tied::start(cmd, Heard::Output).await.map_err(|e| self.cannot_start(e))?;
        let mut lines = BufReader::new(child.output().expect("piped")).lines();
        let (say, mut said) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut say = Some(say);
            // Read to the end: a full pipe must never stall the program.
            while let Ok(Some(line)) = lines.next_line().await {
                let line = serde_json::from_str::<serde_json::Value>(&line).unwrap_or_default();
                let address = line["listenAddr"].as_str().filter(|address| address.starts_with("tc"));
                if let Some((say, address)) = address.and_then(|address| Some((say.take()?, address))) {
                    let _ = say.send(address.to_string());
                }
            }
        });
        let late = tokio::time::sleep(ADDRESS_WAIT);
        let worked = tokio::time::sleep(WORKED);
        tokio::pin!(forwarder, late, worked);
        let mut open = false;
        loop {
            let now = chrono::Utc::now().timestamp();
            // In steps, so that a clock that was set, or a sleep of the computer, is noticed.
            let wait = Duration::from_secs(until.saturating_sub(now).clamp(1, 60) as u64);
            tokio::select! {
                address = &mut said, if !open => {
                    let Ok(address) = address else { anyhow::bail!("the program ended before it said its address") };
                    info!("[tailcat] the door for invitations is open for {} of them", allow.len());
                    open = true;
                    *self.invited.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(address.clone());
                    self.invited.door.send_replace(Door {
                        allow: allow.clone(),
                        at: Some(InvitedAddress { address, port }),
                        error: None,
                    });
                }
                _ = &mut late, if !open => anyhow::bail!("the relay did not answer in time"),
                _ = &mut worked, if open && *failures > 0 => *failures = 0,
                _ = tokio::time::sleep(wait) => {}
                _ = self.invited.wake.notified() => {}
                _ = shutdown.changed() => {}
                status = child.wait() => anyhow::bail!("the program ended: {}", status?),
                _ = &mut forwarder => anyhow::bail!("the forwarder ended"),
            }
            let now = if *shutdown.borrow() { Ok(Default::default()) } else { self.invited_now().await };
            if !now.as_ref().is_ok_and(|(now, _)| now == allow) {
                self.invited.door.send_replace(Door::default());
                let _ = shut.0.send(true);
                if now.as_ref().is_ok_and(|(now, _)| !now.is_empty()) {
                    tokio::time::sleep(GOODBYE).await;
                }
                child.end().await;
                drop(shut);
                // The next one takes the same port.
                let _ = tokio::time::timeout(Duration::from_secs(1), &mut forwarder).await;
                return now.map(|_| ());
            }
            // The same keys, and one of them may end at another time now.
            until = now.map_or(until, |(_, until)| until);
        }
    }

    /// The same port every time: it stands in the invitations that are out.
    async fn invited_listener(&self) -> anyhow::Result<Vec<tokio::net::TcpListener>> {
        let _change = self.changes.lock().await;
        let mut settings = self.store.load_settings();
        if let Some(port) = settings.invited_port {
            return Ok(forwarder::on_this_computer(port).await?);
        }
        let beside = match self.pipe_port() {
            0 => 0,
            port => [port.saturating_add(1), port.saturating_add(2)]
                .into_iter()
                .find(|p| *p != self.server_port && *p != port)
                .unwrap_or(0),
        };
        let listeners = match forwarder::on_this_computer(beside).await {
            Ok(listeners) => listeners,
            Err(_) => forwarder::on_this_computer(0).await?,
        };
        settings.invited_port = Some(listeners[0].local_addr()?.port());
        self.store.save_settings(&settings)?;
        Ok(listeners)
    }
}

struct Shut(watch::Sender<bool>);
impl Drop for Shut {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_joining_needs_gets_through() {
        use http::Method;
        for (method, path) in [
            (Method::GET, "/api/setup/status"),
            (Method::GET, "/api/public/launch-page"),
            (Method::POST, "/api/auth/register"),
            (Method::OPTIONS, "/api/auth/register"),
            (Method::POST, "/api/auth/login"),
            (Method::POST, "/api/invites/look"),
            (Method::POST, "/api/addons/tailcat/keys"),
            (Method::GET, "/api/addons/tailcat/connect"),
        ] {
            assert!(joining_only(&method, path), "{method} {path}");
        }
        for (method, path) in [
            (Method::GET, "/"),
            (Method::GET, ""),
            (Method::GET, "*"),
            (Method::POST, "/api/setup/status"),
            (Method::HEAD, "/api/setup/status"),
            (Method::GET, "/api/auth/register"),
            (Method::GET, "/api/addons/tailcat/keys"),
            (Method::DELETE, "/api/addons/tailcat/keys"),
            (Method::POST, "/api/auth/register/"),
            (Method::POST, "/api//auth/register"),
            (Method::POST, "/api/auth/%72egister"),
            (Method::POST, "/api/auth/../auth/register"),
            (Method::POST, "/api/auth/guest"),
            (Method::POST, "/api/invites"),
            (Method::GET, "/api/invites"),
            (Method::OPTIONS, "/api/messages"),
        ] {
            assert!(!joining_only(&method, path), "{method} {path}");
        }
    }

    /// A stand-in for the program: it notes its number beside itself and says an address.
    #[cfg(unix)]
    fn with_a_door(dir: &Path) -> Arc<TailcatManager> {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("door.sh");
        std::fs::write(&program, "#!/bin/sh\necho $$ >> \"$0.ran\"\necho '{\"listenAddr\":\"tcDOOR\"}'\nexec sleep 60\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut manager = TailcatManager::new(3001, dir);
        Arc::get_mut(&mut manager).unwrap().binary_path = program;
        std::fs::create_dir_all(manager.store.dir()).unwrap();
        std::fs::write(manager.store.dir().join("invited.private.json"), "{}").unwrap();
        manager
    }

    /// The program hands over to this port for as long as it runs.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_port_stays_taken_until_the_program_has_ended() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let manager = with_a_door(dir.path());
        let ran = || std::fs::read_to_string(dir.path().join("door.sh.ran")).unwrap();
        let keys = Arc::new(std::sync::Mutex::new(vec!["a"]));
        let now = keys.clone();
        manager.set_invited_keys(Arc::new(move || {
            let ends_at = chrono::Utc::now().timestamp() + 3600;
            let keys = now.lock().unwrap().iter().map(|key| InvitedKey { public_key: key.repeat(64), ends_at }).collect();
            Box::pin(async move { Ok(keys) })
        }));
        manager.inner.write().await.wanted = true;
        let (stop, stopped) = watch::channel(false);
        let door = tokio::spawn(manager.clone().invited_task(stopped));
        let port = manager.invited_address(&"a".repeat(64)).await.unwrap().port;
        // Another list, then none at all.
        for next in [vec!["a", "b"], vec![]] {
            let program = ran().lines().last().unwrap().to_owned();
            assert!(crate::lifecycle_tests::runs(&program));
            let mut open = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            *keys.lock().unwrap() = next.clone();
            manager.invitations_changed();
            crate::lifecycle_tests::holds_the_port_until_it_ends(&program, port).await;
            let closed = tokio::time::timeout(Duration::from_secs(1), open.read_u8()).await;
            assert!(closed.expect("who was inside is told").is_err());
            if next.contains(&"b") {
                manager.invited_address(&"b".repeat(64)).await.unwrap();
            }
        }
        stop.send(true).unwrap();
        door.await.unwrap();
    }

    /// Nobody says so when a key that is let in gets less time.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_key_that_gets_less_time_ends_when_that_is_up() {
        use std::sync::atomic::AtomicI64;
        let dir = tempfile::tempdir().unwrap();
        let manager = with_a_door(dir.path());
        let now = || chrono::Utc::now().timestamp();
        let ends_at = Arc::new(AtomicI64::new(now() + 3600));
        let until = ends_at.clone();
        manager.set_invited_keys(Arc::new(move || {
            let key = InvitedKey { public_key: "a".repeat(64), ends_at: until.load(Ordering::Relaxed) };
            Box::pin(async move { Ok(vec![key]) })
        }));
        manager.inner.write().await.wanted = true;
        let (stop, stopped) = watch::channel(false);
        let door = tokio::spawn(manager.clone().invited_task(stopped));
        manager.invited_address(&"a".repeat(64)).await.unwrap();
        ends_at.store(now() + 3, Ordering::Relaxed);
        manager.invitations_changed();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(manager.invited_status().0, "its time is not up yet");
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert!(!manager.invited_status().0);
        stop.send(true).unwrap();
        door.await.unwrap();
    }

    #[test]
    fn an_invited_request_is_told_apart_only_on_this_computer() {
        let dir = tempfile::tempdir().unwrap();
        let manager = TailcatManager::new(3001, dir.path());
        let mut headers = http::HeaderMap::new();
        headers.insert(forwarder::PIPE_AUTH_HEADER, manager.invited.token.parse().unwrap());
        let (here, away) = ("127.0.0.1:9".parse().unwrap(), "192.0.2.1:9".parse().unwrap());
        assert!(manager.came_invited(&headers, &here) && !manager.came_invited(&headers, &away));
        assert_eq!(manager.rate_limit_key(&headers, &here), "pipe:invited");
        headers.insert(forwarder::PIPE_AUTH_HEADER, manager.pipe_auth_token.parse().unwrap());
        assert!(!manager.came_invited(&headers, &here), "a member");
    }
}
