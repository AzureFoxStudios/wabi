//! Local HTTP/WebSocket forwarder riding the tailcat SOCKS tunnel.
//!
//! The webview cannot speak SOCKS, so `tailcat_connect` starts two things:
//!   1. `tailcat socks <addr>` — the tunnel. It picks a free port for itself at every
//!      start and says which (`Way`)
//!   2. this forwarder on `127.0.0.1:<proxy_port>` — the webview's target
//!
//! Requests to the forwarder are re-targeted at `server.tailcat:<pipe_port>`
//! (the magic hostname that resolves inside a bound tailcat SOCKS proxy) and
//! dialed through the tunnel (socks5h = remote DNS). The app then points its
//! server URL at the forwarder via the existing `setConfiguredServerUrl`
//! mechanism — no changes to the app's fetch layer.
//!
//! Websockets (socket.io) bridge via HTTP upgrades; if an upgrade ever fails,
//! socket.io degrades to polling on its own.
//!
//! Who gets through (docs/plans/2026-12-23-desktop-tunnel-gate.md):
//!   - a foreign `Host` or `Origin` never;
//!   - a request with this connection's key, always. The app writes the key in
//!     front of the path (`/_wabi-tunnel/<key>/api/…`), its native code in a
//!     header. It is taken off before the server is asked;
//!   - a request without the key only while the person's own switch is on.

use bytes::Bytes;
use futures_util::stream::TryStreamExt;
use http::{header, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::{copy_bidirectional, AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpListener;
use tokio::sync::{watch, Notify};

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type PBody = http_body_util::combinators::BoxBody<Bytes, BoxError>;

fn empty() -> PBody {
    http_body_util::Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

fn is_hop_by_hop(name: &http::HeaderName, upgrading: bool) -> bool {
    if upgrading && (name == header::CONNECTION || name == header::UPGRADE) {
        return false;
    }
    matches!(
        name.as_str(),
        "connection" | "keep-alive" | "proxy-connection" | "te" | "trailer" | "transfer-encoding" | "upgrade"
    )
}

/// Origins the Wabi desktop app loads from: the same set
/// `crate::hosting::local_main_origin` accepts for the main window.
const PACKAGED_APP_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
const DEVELOPMENT_APP_ORIGIN: &str = "http://localhost:5173";

/// The forwarder answers only requests addressed to its own loopback name
/// and port, and only from the Wabi app's own web origin. A foreign Host
/// (DNS rebinding) or a foreign Origin (any other web page, `null`
/// included) is refused. A request without Origin passes this check: the
/// app's own `<img>`/`<video>` loads send none.
fn admitted_host_and_origin(headers: &http::HeaderMap, listen_port: u16, development: bool) -> bool {
    let mut hosts = headers.get_all(header::HOST).iter();
    let host = match (hosts.next(), hosts.next()) {
        (Some(host), None) => host,
        _ => return false,
    };
    let Ok(host) = host.to_str() else {
        return false;
    };
    let host_ok = [format!("127.0.0.1:{listen_port}"), format!("localhost:{listen_port}")]
        .iter()
        .any(|own| host.eq_ignore_ascii_case(own));
    if !host_ok {
        return false;
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    match (origins.next(), origins.next()) {
        (None, _) => true,
        (Some(origin), None) => match origin.to_str() {
            Ok(origin) => {
                PACKAGED_APP_ORIGINS.contains(&origin) || (development && origin == DEVELOPMENT_APP_ORIGIN)
            }
            Err(_) => false,
        },
        (Some(_), Some(_)) => false,
    }
}

/// What stands in front of the path of a request the app's page makes.
const KEY_PREFIX: &str = "/_wabi-tunnel/";
/// How the app's native code carries the key: an address can end up in an error text.
pub const KEY_HEADER: &str = "x-wabi-tunnel-key";

/// What the forwarder notices about the line behind it.
pub struct Pulse {
    started: Instant,
    /// Milliseconds after `started` at which the server was last heard.
    heard: AtomicU64,
    /// Something broke off. That alone does not say that the line is dead.
    pub broke_off: Notify,
}

impl Default for Pulse {
    fn default() -> Self {
        Self { started: Instant::now(), heard: AtomicU64::new(0), broke_off: Notify::new() }
    }
}

impl Pulse {
    pub fn hear(&self) {
        self.heard.store(self.started.elapsed().as_millis() as u64, Ordering::Relaxed);
    }
    pub fn quiet_for(&self) -> Duration {
        self.started.elapsed().saturating_sub(Duration::from_millis(self.heard.load(Ordering::Relaxed)))
    }
}

/// What comes from the server, noticed. What the app sends proves nothing.
struct Heard<T> {
    io: T,
    pulse: Arc<Pulse>,
}
impl<T: AsyncRead + Unpin> AsyncRead for Heard<T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, into: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = into.filled().len();
        let read = Pin::new(&mut self.io).poll_read(cx, into);
        if into.filled().len() > before {
            self.pulse.hear();
        }
        read
    }
}
impl<T: AsyncWrite + Unpin> AsyncWrite for Heard<T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, from: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, from)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// One line that was dialled: the program that carries it, and the port it took on this
/// computer. Nobody else can have said the port, because it comes from the program itself.
pub struct Way {
    runs: Box<dyn Fn() -> bool + Send + Sync>,
    port: OnceLock<u16>,
    client: OnceLock<reqwest::Client>,
}

impl Way {
    /// `runs`: whether the program that carries this line is still running.
    pub fn new(runs: impl Fn() -> bool + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { runs: Box::new(runs), port: OnceLock::new(), client: OnceLock::new() })
    }

    /// It has reached the server, and listens here.
    pub fn listens_at(&self, port: u16) {
        let _ = self.port.set(port);
    }

    pub fn is_ready(&self) -> bool {
        self.port.get().is_some()
    }

    /// For everything the app asks. `None`: this line does not carry anything, or not yet.
    fn client(self: &Arc<Self>) -> Option<reqwest::Client> {
        if !(self.runs)() {
            return None;
        }
        if self.client.get().is_none() {
            let _ = self.client.set(upstream_client(self.over_it()?).ok()?);
        }
        self.client.get().cloned()
    }

    /// A client whose connections all go through this line. Another program can have the
    /// port as soon as this one has ended: a connection counts when the program still runs
    /// after it stands, and before that nothing of a request is sent.
    pub fn over_it(self: &Arc<Self>) -> Option<reqwest::ClientBuilder> {
        let proxy = reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", self.port.get()?)).ok()?;
        Some(reqwest::Client::builder().proxy(proxy).connector_layer(WhileItRuns(Arc::downgrade(self))))
    }
}

/// Lets a new connection through only while the program of its line runs.
#[derive(Clone)]
struct WhileItRuns(std::sync::Weak<Way>);
#[derive(Clone)]
struct Checked<S> {
    connector: S,
    way: std::sync::Weak<Way>,
}
impl<S> tower_layer::Layer<S> for WhileItRuns {
    type Service = Checked<S>;
    fn layer(&self, connector: S) -> Checked<S> {
        Checked { connector, way: self.0.clone() }
    }
}
impl<S, R> tower_service::Service<R> for Checked<S>
where
    S: tower_service::Service<R, Error = BoxError>,
    S::Future: Send + 'static,
    S::Response: 'static,
{
    type Response = S::Response;
    type Error = BoxError;
    type Future = Pin<Box<dyn std::future::Future<Output = Result<S::Response, BoxError>> + Send>>;
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), BoxError>> {
        self.connector.poll_ready(cx)
    }
    fn call(&mut self, to: R) -> Self::Future {
        let (connecting, way) = (self.connector.call(to), self.way.clone());
        Box::pin(async move {
            let connection = connecting.await?;
            match way.upgrade() {
                Some(way) if (way.runs)() => Ok(connection),
                _ => Err("the program of this line has ended".into()),
            }
        })
    }
}

/// The door of one connection.
pub struct Door {
    pub pulse: Arc<Pulse>,
    /// Says when this tunnel ends.
    stopped: watch::Receiver<bool>,
    listen_port: u16,
    development: bool,
    key: String,
    /// The person's switch: whether other programs get through without the key.
    open: watch::Receiver<bool>,
}

impl Door {
    pub fn new(listen_port: u16, key: String, open: watch::Receiver<bool>, stopped: watch::Receiver<bool>) -> Self {
        Self { pulse: Arc::default(), stopped, listen_port, development: cfg!(debug_assertions), key, open }
    }

    fn is_key(&self, given: &[u8]) -> bool {
        // Compared to the end, so the time taken says nothing about the key.
        !self.key.is_empty()
            && given.len() == self.key.len()
            && given.iter().zip(self.key.as_bytes()).fold(0, |rest, (a, b)| rest | (a ^ b)) == 0
    }
}

#[derive(Debug, PartialEq)]
struct Admitted {
    /// Path and query as the server gets them.
    path: String,
    /// The key stood in the path, so an address the server answers with needs it too.
    key_in_path: bool,
    /// The app itself; everybody else is here because the switch is on.
    app: bool,
}

#[derive(Debug, PartialEq)]
enum Refusal {
    /// The switch would not help: a web page, or a wrong key.
    Never,
    /// Another program while the door is closed.
    Closed,
}

impl Refusal {
    fn text(&self) -> &'static str {
        match self {
            Self::Never => "This private tunnel only serves the Wabi app\n",
            Self::Closed => "This private tunnel only serves the Wabi app. To let other programs on this computer use it, open Wabi on this computer, go to Settings > Privacy & security > Private access and turn on \"Let other programs on this computer use private access\".\n",
        }
    }
}

/// Browsers say when a page of another site asks; other programs do not. This
/// catches what carries no `Origin`, such as a picture in a foreign page.
fn asked_by_another_site(headers: &http::HeaderMap, listen_port: u16) -> bool {
    let foreign_site = headers.get_all("sec-fetch-site").iter().any(|site| site != "none" && site != "same-origin");
    let foreign_referer = headers.get_all(header::REFERER).iter().any(|referer| {
        let own = [format!("http://127.0.0.1:{listen_port}/"), format!("http://localhost:{listen_port}/")];
        !referer.to_str().is_ok_and(|referer| own.iter().any(|own| referer.starts_with(own)))
    });
    foreign_site || foreign_referer
}

fn admit(door: &Door, uri: &http::Uri, headers: &http::HeaderMap) -> Result<Admitted, Refusal> {
    if !admitted_host_and_origin(headers, door.listen_port, door.development) {
        return Err(Refusal::Never);
    }
    let asked = uri.path_and_query().map(|asked| asked.as_str()).unwrap_or("/");
    if let Some(rest) = asked.strip_prefix(KEY_PREFIX) {
        let end = rest.find(['/', '?']).unwrap_or(rest.len());
        if !door.is_key(&rest.as_bytes()[..end]) {
            return Err(Refusal::Never);
        }
        let rest = &rest[end..];
        let path = if rest.starts_with('/') { rest.to_string() } else { format!("/{rest}") };
        return Ok(Admitted { path, key_in_path: true, app: true });
    }
    let path = asked.to_string();
    let mut given = headers.get_all(KEY_HEADER).iter();
    if let Some(key) = given.next() {
        return if given.next().is_none() && door.is_key(key.as_bytes()) {
            Ok(Admitted { path, key_in_path: false, app: true })
        } else {
            Err(Refusal::Never)
        };
    }
    if asked_by_another_site(headers, door.listen_port) {
        return Err(Refusal::Never);
    }
    if *door.open.borrow() {
        Ok(Admitted { path, key_in_path: false, app: false })
    } else {
        Err(Refusal::Closed)
    }
}

fn refused(why: Refusal) -> Response<PBody> {
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(
            http_body_util::Full::new(Bytes::from_static(why.text().as_bytes()))
                .map_err(|never| match never {})
                .boxed(),
        )
        .expect("static response")
}

/// The app's page asked with the key in the address, so it needs the key in the
/// address it is sent on to, if that is still this server.
fn onward(location: &http::HeaderValue, target: &str, key: &str) -> Option<http::HeaderValue> {
    let location = location.to_str().ok()?;
    let path = match location.strip_prefix(&format!("http://{target}")) {
        Some("") => "/",
        Some(path) if path.starts_with(['/', '?', '#']) => path,
        Some(_) => return None,
        None if location.starts_with('/') && !location.starts_with("//") => location,
        None => return None,
    };
    let slash = if path.starts_with('/') { "" } else { "/" };
    http::HeaderValue::from_str(&format!("{KEY_PREFIX}{key}{slash}{path}")).ok()
}

/// The server and nothing else: a redirect goes back to whoever asked, and this
/// forwarder never follows one to another place.
fn upstream_client(builder: reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
    builder.redirect(reqwest::redirect::Policy::none()).build()
}

/// Run the forwarder on a pre-bound loopback listener until `shutdown` fires, over whatever
/// line there is at the time.
/// `target_authority` is e.g. `server.tailcat:3102`.
pub async fn run(
    listener: TcpListener,
    target_authority: String,
    ways: watch::Receiver<Option<Arc<Way>>>,
    door: Door,
) -> anyhow::Result<()> {
    let listen = listener.local_addr()?;
    let door = Arc::new(door);
    let mut shutdown = door.stopped.clone();
    let for_each = door.stopped.clone();
    log::info!("[tailcat-proxy] forwarder on {listen} -> {target_authority}");
    loop {
        tokio::select! {
            // Also when nobody is left who could say so.
            _ = shutdown.wait_for(|stopped| *stopped) => return Ok(()),
            accepted = listener.accept() => {
                let (stream, _peer) = match accepted {
                    Ok(v) => v,
                    Err(e) => {
                        log::warn!("[tailcat-proxy] accept error: {e}");
                        continue;
                    }
                };
                let ways = ways.clone();
                let target = target_authority.clone();
                let door = door.clone();
                let mut stopped = for_each.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req| {
                        // The line of this moment: a new one takes its place while the door stays.
                        let way = ways.borrow().clone();
                        let target = target.clone();
                        let door = door.clone();
                        async move {
                            Ok::<_, std::convert::Infallible>(
                                proxy_one(way, target, door, req).await,
                            )
                        }
                    });
                    // with_upgrades(): socket.io websockets.
                    let connection = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades();
                    // The next tunnel can have the same port and another key. A
                    // browser keeps connections, and one that outlived its tunnel
                    // would refuse the new key.
                    tokio::select! {
                        _ = connection => {}
                        _ = stopped.wait_for(|stopped| *stopped) => {}
                    }
                });
            }
        }
    }
}

/// Until the person closes the door; never for the app itself.
async fn closed_to(app: bool, mut open: watch::Receiver<bool>) {
    if app || open.wait_for(|open| !open).await.is_err() {
        std::future::pending::<()>().await;
    }
}

async fn proxy_one(
    way: Option<Arc<Way>>,
    target: String,
    door: Arc<Door>,
    req: Request<Incoming>,
) -> Response<PBody> {
    let admitted = match admit(&door, req.uri(), req.headers()) {
        Ok(admitted) => admitted,
        Err(why) => return refused(why),
    };
    /// Nobody waits for an answer any more: it came, it broke off, or the page gave up.
    struct Waiting(Option<Arc<Pulse>>);
    impl Drop for Waiting {
        fn drop(&mut self) {
            if let Some(pulse) = &self.0 {
                pulse.broke_off.notify_one();
            }
        }
    }
    let mut waiting = Waiting(Some(door.pulse.clone()));
    let answer = match way.and_then(|way| way.client()) {
        Some(client) => proxy_inner(client, &target, &door, admitted, req).await,
        None => Err(anyhow::anyhow!("there is no line to the server now")),
    };
    match answer {
        Ok(res) => {
            door.pulse.hear();
            waiting.0 = None;
            res
        }
        Err(e) => {
            log::warn!("[tailcat-proxy] error: {e}");
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(empty())
                .expect("static response")
        }
    }
}

async fn proxy_inner(
    client: reqwest::Client,
    target: &str,
    door: &Door,
    admitted: Admitted,
    req: Request<Incoming>,
) -> anyhow::Result<Response<PBody>> {
    let (mut parts, body) = req.into_parts();
    let server_upgrade = parts.extensions.remove::<OnUpgrade>();
    let upgrading = server_upgrade.is_some();

    let url: reqwest::Url = format!("http://{target}{}", admitted.path).parse()?;

    let mut builder = client.request(
        reqwest::Method::from_bytes(parts.method.as_str().as_bytes())?,
        url,
    );
    for (name, value) in parts.headers.iter() {
        if is_hop_by_hop(name, upgrading) || name == header::HOST || name == KEY_HEADER {
            continue;
        }
        // A file loaded with the key can name its own address when it asks for another.
        if name == header::REFERER && value.as_bytes().windows(door.key.len().max(1)).any(|part| door.is_key(part)) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder = builder.header(header::HOST, target);
    // NOTE: no request-side extension plumbing needed — reqwest performs the
    // upgrade from the response side (Response::upgrade), driven by the
    // forwarded Connection/Upgrade headers.
    // Stream the request body straight through (uploads must not buffer).
    let stream = body.into_data_stream();
    let builder = builder.body(reqwest::Body::wrap_stream(stream));

    // The address stays out of the error: it can hold a signed file link.
    let cres = builder.send().await.map_err(reqwest::Error::without_url)?;
    let status = cres.status();
    let is_101 = status == StatusCode::SWITCHING_PROTOCOLS;
    let mut headers: Vec<(http::HeaderName, http::HeaderValue)> = Vec::new();
    for (name, value) in cres.headers().iter() {
        if is_hop_by_hop(name, is_101) {
            continue;
        }
        let onward = (admitted.key_in_path && name == header::LOCATION)
            .then(|| onward(value, target, &door.key))
            .flatten();
        headers.push((name.clone(), onward.unwrap_or_else(|| value.clone())));
    }
    // upgrade(self) consumes the response — split it last.
    let (client_upgrade, body_stream) = if is_101 {
        (Some(cres.upgrade()), None)
    } else {
        (None, Some(cres.bytes_stream()))
    };

    let mut res = Response::builder().status(status);
    for (name, value) in headers {
        res = res.header(name, value);
    }
    let body: PBody = match body_stream {
        Some(stream) if admitted.app => http_body_util::BodyExt::boxed(http_body_util::StreamBody::new(
            stream
                .map_err(|e| Box::new(e) as BoxError)
                .map_ok({
                    let pulse = door.pulse.clone();
                    move |part| {
                        pulse.hear();
                        http_body::Frame::data(part)
                    }
                }),
        )),
        // An error, not an end: a half file must not look like a whole one.
        Some(stream) => {
            let closed = Box::pin(closed_to(false, door.open.clone()));
            http_body_util::BodyExt::boxed(http_body_util::StreamBody::new(futures_util::stream::try_unfold(
                (Box::pin(stream), closed),
                |(mut stream, mut closed)| async move {
                    tokio::select! {
                        biased;
                        _ = &mut closed => Err(BoxError::from("the door was closed")),
                        part = stream.try_next() => Ok(part
                            .map_err(|e| Box::new(e) as BoxError)?
                            .map(|part| (http_body::Frame::data(part), (stream, closed)))),
                    }
                },
            )))
        }
        None => empty(),
    };
    let out = res.body(body)?;

    if is_101 {
        // The downstream handle belongs to the incoming request, not the
        // response we constructed. Keep it paired with reqwest's upstream IO.
        if let (Some(su), Some(cu)) = (server_upgrade, client_upgrade) {
            let closed = closed_to(admitted.app, door.open.clone());
            let mut stopped = door.stopped.clone();
            let pulse = door.pulse.clone();
            tokio::spawn(async move {
                let server_io = match su.await {
                    Ok(io) => io,
                    Err(e) => {
                        log::warn!("[tailcat-proxy] server-side upgrade failed: {e}");
                        return;
                    }
                };
                let client_io = match cu.await {
                    Ok(io) => io,
                    Err(e) => {
                        log::warn!("[tailcat-proxy] client-side upgrade failed: {e}");
                        return;
                    }
                };
                // server side: hyper rt traits -> tokio via TokioIo;
                // reqwest::Upgraded already speaks tokio traits.
                let mut server_io = TokioIo::new(server_io);
                // A chat that goes on says that the line lives, whatever else gets no answer.
                let mut client_io = Heard { io: client_io, pulse: pulse.clone() };
                // Closing the door also ends what another program has open.
                tokio::select! {
                    done = copy_bidirectional(&mut server_io, &mut client_io) => {
                        if let Err(e) = done {
                            log::debug!("[tailcat-proxy] tunnel closed: {e}");
                        }
                        pulse.broke_off.notify_one();
                    }
                    _ = stopped.wait_for(|stopped| *stopped) => {}
                    _ = closed => log::info!("[tailcat-proxy] the door was closed: another program's connection ended"),
                }
            });
        }
    }

    Ok(out)
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[tokio::test]
    async fn upgrade_bridges_bytes_in_both_directions() {
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = target_listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let (stream, _) = target_listener.accept().await.unwrap();
            let service = service_fn(|req: Request<Incoming>| async move {
                let upgrade = hyper::upgrade::on(req);
                tokio::spawn(async move {
                    let mut io = TokioIo::new(upgrade.await.unwrap());
                    io.write_all(b"HELLO").await.unwrap();
                    let mut request = [0; 4];
                    io.read_exact(&mut request).await.unwrap();
                    assert_eq!(&request, b"PING");
                    io.write_all(b"PONG").await.unwrap();
                });
                Ok::<_, std::convert::Infallible>(
                    Response::builder()
                        .status(StatusCode::SWITCHING_PROTOCOLS)
                        .header(header::CONNECTION, "upgrade")
                        .header(header::UPGRADE, "wabi-test")
                        .body(empty())
                        .unwrap(),
                )
            });
            hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await
                .unwrap();
        });
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_address = proxy_listener.local_addr().unwrap();
        let (_running, stopped) = watch::channel(false);
        let forwarder = tokio::spawn(async move {
            let (stream, _peer) = proxy_listener.accept().await.unwrap();
            let way = Way::new(|| true);
            way.client.set(reqwest::Client::builder().no_proxy().build().unwrap()).unwrap();
            let target = target.to_string();
            let door = Arc::new(Door { pulse: Arc::default(),
                stopped, listen_port: proxy_address.port(), development: false, key: "k".repeat(64), open: watch::channel(true).1,
            });
            let service = service_fn(move |req| {
                let way = way.clone();
                let target = target.clone();
                let door = door.clone();
                async move {
                    Ok::<_, std::convert::Infallible>(proxy_one(Some(way), target, door, req).await)
                }
            });
            hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut client = TcpStream::connect(proxy_address).await.unwrap();
            let request = format!(
                "GET /upgrade HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: upgrade\r\nUpgrade: wabi-test\r\n\r\n",
                proxy_address.port()
            );
            client.write_all(request.as_bytes()).await.unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                headers.push(client.read_u8().await.unwrap());
                assert!(headers.len() < 8192);
            }
            assert!(headers.starts_with(b"HTTP/1.1 101"));
            let mut greeting = [0; 5];
            client.read_exact(&mut greeting).await.expect("upstream bytes cross the upgraded proxy");
            assert_eq!(&greeting, b"HELLO");
            client.write_all(b"PING").await.unwrap();
            let mut response = [0; 4];
            client.read_exact(&mut response).await.unwrap();
            assert_eq!(&response, b"PONG");
        }).await.expect("upgrade round trip must not hang");
        upstream.await.unwrap();
        forwarder.await.unwrap();
    }
}

#[cfg(test)]
mod admission_tests {
    use super::admitted_host_and_origin;
    use http::{header, HeaderMap, HeaderValue};

    fn headers(hosts: &[&str], origin: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        for host in hosts {
            map.append(header::HOST, HeaderValue::from_str(host).unwrap());
        }
        if let Some(origin) = origin {
            map.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
        }
        map
    }

    #[test]
    fn own_host_without_origin_is_admitted() {
        assert!(admitted_host_and_origin(&headers(&["127.0.0.1:41000"], None), 41000, false));
        assert!(admitted_host_and_origin(&headers(&["LOCALHOST:41000"], None), 41000, false));
    }

    #[test]
    fn app_origins_are_admitted() {
        for origin in ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"] {
            assert!(admitted_host_and_origin(&headers(&["localhost:41000"], Some(origin)), 41000, false), "{origin}");
            assert!(admitted_host_and_origin(&headers(&["127.0.0.1:41000"], Some(origin)), 41000, true), "{origin}");
        }
    }

    #[test]
    fn foreign_or_missing_host_is_refused() {
        assert!(!admitted_host_and_origin(&headers(&["attacker.example:41000"], None), 41000, false));
        assert!(!admitted_host_and_origin(&headers(&["127.0.0.1:41001"], None), 41000, false));
        assert!(!admitted_host_and_origin(&headers(&["127.0.0.1"], None), 41000, false));
        assert!(!admitted_host_and_origin(&headers(&[], None), 41000, false));
        assert!(!admitted_host_and_origin(
            &headers(&["127.0.0.1:41000", "attacker.example:41000"], Some("tauri://localhost")),
            41000,
            false
        ));
        assert!(!admitted_host_and_origin(&headers(&["127.0.0.1:41000", "127.0.0.1:41000"], None), 41000, false));
    }

    #[test]
    fn foreign_origins_are_refused() {
        for origin in ["https://evil.example", "null", "http://127.0.0.1:41000", "tauri://localhost.evil.example"] {
            assert!(!admitted_host_and_origin(&headers(&["127.0.0.1:41000"], Some(origin)), 41000, true), "{origin}");
        }
    }

    #[test]
    fn development_origin_is_admitted_only_in_development() {
        let map = headers(&["127.0.0.1:41000"], Some("http://localhost:5173"));
        assert!(admitted_host_and_origin(&map, 41000, true));
        assert!(!admitted_host_and_origin(&map, 41000, false));
    }
}

#[cfg(test)]
mod door_tests {
    use super::*;
    use std::net::SocketAddr;
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const KEY: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const WEB_PAGE: &str = "This private tunnel only serves the Wabi app\n";

    /// A stand-in server that writes down each request as it arrives: `/path`, then its headers.
    async fn upstream() -> (SocketAddr, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let log = log.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |mut req: Request<Incoming>| {
                        log.lock().unwrap().push(format!("{} {:?}", req.uri(), req.headers()));
                        async move {
                            let answer = Response::builder();
                            let answer = match req.uri().path() {
                                "/moved" => answer.status(StatusCode::FOUND).header(header::LOCATION, "/there?a=1"),
                                "/elsewhere" => answer.status(StatusCode::FOUND).header(header::LOCATION, "http://other.example/x"),
                                "/socket" => {
                                    let upgrade = hyper::upgrade::on(&mut req);
                                    tokio::spawn(async move {
                                        let mut io = TokioIo::new(upgrade.await.unwrap());
                                        let mut byte = [0];
                                        while io.read_exact(&mut byte).await.is_ok() { io.write_all(&byte).await.unwrap(); }
                                    });
                                    answer.status(StatusCode::SWITCHING_PROTOCOLS)
                                        .header(header::CONNECTION, "upgrade").header(header::UPGRADE, "echo")
                                }
                                _ => answer,
                            };
                            // One part at once, and the rest only much later.
                            let body = if req.uri().path() == "/slow" {
                                http_body_util::StreamBody::new(futures_util::stream::try_unfold(0, |turn| async move {
                                    if turn > 0 { tokio::time::sleep(Duration::from_secs(60)).await; }
                                    Ok(Some((http_body::Frame::data(Bytes::from_static(b"part")), turn + 1)))
                                })).boxed()
                            } else { empty() };
                            Ok::<_, std::convert::Infallible>(answer.body(body).unwrap())
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
        });
        (address, seen)
    }

    /// A SOCKS proxy that leads to `target` wherever it is asked to go, as Tailcat does for the server's name.
    async fn socks(target: SocketAddr) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut head = [0; 2];
                    stream.read_exact(&mut head).await.unwrap();
                    stream.read_exact(&mut vec![0; head[1] as usize]).await.unwrap();
                    stream.write_all(&[5, 0]).await.unwrap();
                    let mut asked = [0; 5];
                    stream.read_exact(&mut asked).await.unwrap();
                    assert_eq!(asked[3], 3, "asked by name");
                    let mut name = vec![0; asked[4] as usize + 2];
                    stream.read_exact(&mut name).await.unwrap();
                    assert_eq!(&name[..asked[4] as usize], b"server.tailcat");
                    stream.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
                    let mut server = TcpStream::connect(target).await.unwrap();
                    let _ = copy_bidirectional(&mut stream, &mut server).await;
                });
            }
        });
        port
    }

    struct Setup { pulse: Arc<Pulse>, door: SocketAddr, seen: Arc<Mutex<Vec<String>>>, open: watch::Sender<bool>, stop: watch::Sender<bool> }

    /// The forwarder as the app runs it, in front of the stand-ins.
    async fn setup(open: bool) -> Setup {
        let (server, seen) = upstream().await;
        let socks = socks(server).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let door = listener.local_addr().unwrap();
        let (open, is_open) = watch::channel(open);
        let (stop, stopped) = watch::channel(false);
        let front = Door::new(door.port(), KEY.into(), is_open, stopped);
        let pulse = front.pulse.clone();
        let way = Way::new(|| true);
        way.listens_at(socks);
        tokio::spawn(run(listener, "server.tailcat:80".into(), watch::channel(Some(way)).1, front));
        Setup { pulse, door, seen, open, stop }
    }

    impl Setup {
        async fn ask(&self, path: &str, headers: &[&str]) -> String {
            self.ask_as(&format!("127.0.0.1:{}", self.door.port()), path, headers).await
        }
        async fn ask_as(&self, host: &str, path: &str, headers: &[&str]) -> String {
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut stream = TcpStream::connect(self.door).await.unwrap();
                let extra: String = headers.iter().map(|header| format!("{header}\r\n")).collect();
                stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n").as_bytes()).await.unwrap();
                let mut answer = Vec::new();
                stream.read_to_end(&mut answer).await.unwrap();
                String::from_utf8_lossy(&answer).into_owned()
            }).await.expect("the forwarder answers")
        }
        fn asked(&self) -> Vec<String> { std::mem::take(&mut self.seen.lock().unwrap()) }
        /// Refused, and the server never heard of it.
        fn refused(&self, answer: &str, body: &str) {
            assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
            assert!(answer.ends_with(body), "{answer}");
            assert!(!answer.contains(KEY), "{answer}");
            assert_eq!(self.asked(), Vec::<String>::new());
        }
        async fn socket(&self, path: &str) -> TcpStream {
            let mut stream = TcpStream::connect(self.door).await.unwrap();
            stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: upgrade\r\nUpgrade: echo\r\n\r\n", self.door.port()).as_bytes()).await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") { head.push(stream.read_u8().await.unwrap()); }
            assert!(head.starts_with(b"HTTP/1.1 101"), "{}", String::from_utf8_lossy(&head));
            stream
        }
    }
    fn keyed(path: &str) -> String { format!("{KEY_PREFIX}{KEY}{path}") }

    #[tokio::test]
    async fn a_closed_door_needs_the_key() {
        let it = setup(false).await;
        for headers in [&[][..], &["Origin: tauri://localhost"], &["Sec-Fetch-Site: none"]] {
            let answer = it.ask("/api/x", headers).await;
            assert!(answer.contains("Let other programs on this computer use private access"), "names the switch: {answer}");
            it.refused(&answer, ".\n");
        }
        it.refused(&it.ask("/api/x", &["Sec-Fetch-Site: cross-site"]).await, WEB_PAGE);
        for headers in [&[][..], &["Origin: tauri://localhost"], &["Sec-Fetch-Site: cross-site", "Referer: tauri://localhost/"]] {
            assert!(it.ask(&keyed("/api/x?a=1"), headers).await.starts_with("HTTP/1.1 200"));
            let asked = it.asked();
            assert_eq!(asked.len(), 1);
            assert!(asked[0].starts_with("/api/x?a=1 "), "the key is taken off: {}", asked[0]);
            assert!(!asked[0].contains(KEY), "{}", asked[0]);
        }
    }

    #[tokio::test]
    async fn a_wrong_or_misplaced_key_is_no_key() {
        for open in [false, true] {
            let it = setup(open).await;
            let wrong = KEY.replace("00", "01");
            for path in [
                format!("{KEY_PREFIX}{wrong}/api/x"), format!("{KEY_PREFIX}/api/x"), KEY_PREFIX.to_string(),
                format!("{KEY_PREFIX}{}/api/x", &KEY[1..]), format!("{KEY_PREFIX}{KEY}0/api/x"), format!("{KEY_PREFIX}{}/api/x", KEY.to_uppercase()),
            ] {
                it.refused(&it.ask(&path, &[]).await, WEB_PAGE);
            }
            it.refused(&it.ask("/api/x", &[&format!("{KEY_HEADER}: {wrong}")]).await, WEB_PAGE);
            it.refused(&it.ask("/api/x", &[&format!("{KEY_HEADER}: {KEY}"), &format!("{KEY_HEADER}: {KEY}")]).await, WEB_PAGE);
        }
        let it = setup(false).await;
        for path in [format!("/api/x?key={KEY}"), format!("/x{}", keyed("/api/x")), format!("/{}", keyed("/api/x"))] {
            it.refused(&it.ask(&path, &[]).await, ".\n");
        }
    }

    #[tokio::test]
    async fn an_open_door_lets_programs_in_and_web_pages_not() {
        let it = setup(true).await;
        assert!(it.ask("/api/x", &[]).await.starts_with("HTTP/1.1 200"));
        assert!(it.ask("/api/x", &["Sec-Fetch-Site: none"]).await.starts_with("HTTP/1.1 200"), "an address typed into a browser");
        assert_eq!(it.asked().len(), 2);
        for headers in [&["Origin: https://evil.example"][..], &["Origin: null"], &["Sec-Fetch-Site: cross-site"], &["Sec-Fetch-Site: same-site"], &["Referer: https://evil.example/"]] {
            it.refused(&it.ask("/api/x", headers).await, WEB_PAGE);
        }
        let rebound = format!("attacker.example:{}", it.door.port());
        it.refused(&it.ask_as(&rebound, "/api/x", &[]).await, WEB_PAGE);
        // The key does not help a page that got hold of it.
        it.refused(&it.ask_as(&rebound, &keyed("/api/x"), &[]).await, WEB_PAGE);
        it.refused(&it.ask(&keyed("/api/x"), &["Origin: https://evil.example"]).await, WEB_PAGE);
    }

    #[tokio::test]
    async fn the_switch_works_at_once_and_ends_open_connections_of_others() {
        let it = setup(true).await;
        let mut other = it.socket("/socket").await;
        let mut app = it.socket(&keyed("/socket")).await;
        for stream in [&mut other, &mut app] {
            stream.write_all(b"a").await.unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), b'a');
        }
        it.asked();
        it.open.send_replace(false);
        let ended = tokio::time::timeout(Duration::from_secs(5), other.read_u8()).await.expect("ends");
        assert!(ended.is_err());
        it.refused(&it.ask("/api/x", &[]).await, ".\n");
        app.write_all(b"b").await.unwrap();
        assert_eq!(app.read_u8().await.unwrap(), b'b', "the app's own connection stays");
    }

    #[tokio::test]
    async fn closing_the_door_ends_a_download_of_another_program() {
        let it = setup(true).await;
        for (path, app) in [("/slow".to_string(), false), (keyed("/slow"), true)] {
            it.open.send_replace(true);
            let mut stream = TcpStream::connect(it.door).await.unwrap();
            stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", it.door.port()).as_bytes()).await.unwrap();
            let mut seen = Vec::new();
            while !seen.windows(4).any(|four| four == b"part") { seen.push(stream.read_u8().await.unwrap()); }
            it.open.send_replace(false);
            let mut rest = Vec::new();
            let ended = tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut rest)).await.is_ok();
            assert_eq!(ended, !app, "{path}");
            assert!(!rest.ends_with(b"0\r\n\r\n"), "it does not look finished");
        }
    }

    #[tokio::test]
    async fn no_connection_outlives_its_tunnel() {
        let it = setup(false).await;
        let mut socket = it.socket(&keyed("/socket")).await;
        let mut kept = TcpStream::connect(it.door).await.unwrap();
        kept.write_all(format!("GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", keyed("/a"), it.door.port()).as_bytes()).await.unwrap();
        assert_eq!(kept.read_u8().await.unwrap(), b'H');
        it.stop.send(true).unwrap();
        for stream in [&mut kept, &mut socket] {
            let mut rest = Vec::new();
            let ended = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut rest)).await;
            assert!(ended.is_ok(), "a browser would use it for the next tunnel");
        }
    }

    #[tokio::test]
    async fn a_chat_that_goes_on_says_that_the_line_lives() {
        let it = setup(false).await;
        let mut chat = it.socket(&keyed("/socket")).await;
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(it.pulse.quiet_for() >= Duration::from_millis(600));
        chat.write_all(b"a").await.unwrap();
        assert_eq!(chat.read_u8().await.unwrap(), b'a');
        assert!(it.pulse.quiet_for() < Duration::from_millis(500));
    }

    /// The port a program had is free for anybody once it has ended.
    #[tokio::test]
    async fn nothing_is_asked_over_a_line_whose_program_has_ended() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};
        let (first, second) = (upstream().await, upstream().await);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let door = listener.local_addr().unwrap();
        let (ways, now) = watch::channel(None);
        let (_stop, stopped) = watch::channel(false);
        tokio::spawn(run(listener, "server.tailcat:80".into(), now, Door::new(door.port(), KEY.into(), watch::channel(false).1, stopped)));
        let ask = |path: &str| {
            let request = format!("GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", keyed(path), door.port());
            async move {
                let mut stream = TcpStream::connect(door).await.unwrap();
                stream.write_all(request.as_bytes()).await.unwrap();
                let mut answer = String::new();
                stream.read_to_string(&mut answer).await.unwrap();
                answer[9..12].to_string()
            }
        };
        assert_eq!(ask("/nothing-dialled").await, "502");
        // Silent: it has not said where it listens.
        let silent = Way::new(|| true);
        ways.send_replace(Some(silent.clone()));
        assert_eq!(ask("/silent").await, "502");

        let runs = Arc::new(AtomicBool::new(true));
        let way = { let runs = runs.clone(); Way::new(move || runs.load(Ordering::SeqCst)) };
        way.listens_at(socks(first.0).await);
        ways.send_replace(Some(way.clone()));
        assert_eq!(ask("/a").await, "200");
        runs.store(false, Ordering::SeqCst);
        assert_eq!(ask("/b").await, "502", "whoever listens there now");
        assert!(way.over_it().unwrap().build().unwrap().get("http://server.tailcat/c").send().await.is_err());
        // It ends right between the question whether it runs and the connection.
        let asked = Arc::new(AtomicUsize::new(0));
        let ending = { let asked = asked.clone(); Way::new(move || asked.fetch_add(1, Ordering::SeqCst) == 0) };
        ending.listens_at(socks(first.0).await);
        ways.send_replace(Some(ending));
        assert_eq!(ask("/d").await, "502");
        assert_eq!(asked.load(Ordering::SeqCst), 2);

        let next = Way::new(|| true);
        next.listens_at(socks(second.0).await);
        ways.send_replace(Some(next));
        assert_eq!(ask("/e").await, "200", "the door stays while the line behind it is another one");
        let paths = |seen: &Arc<Mutex<Vec<String>>>| seen.lock().unwrap().iter().map(|one| one.split(' ').next().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!((paths(&first.1), paths(&second.1)), (vec!["/a".to_string()], vec!["/e".to_string()]));
    }

    #[tokio::test]
    async fn a_forwarder_nobody_holds_any_more_ends() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (stop, stopped) = watch::channel(false);
        let forwarder = tokio::spawn(run(listener, "server.tailcat:80".into(), watch::channel(None).1, Door::new(1, KEY.into(), watch::channel(false).1, stopped)));
        drop(stop);
        assert!(tokio::time::timeout(Duration::from_secs(5), forwarder).await.is_ok());
    }

    #[tokio::test]
    async fn the_key_in_a_header_is_taken_off_and_never_passed_on() {
        let it = setup(false).await;
        assert!(it.ask("/api/x", &[&format!("X-Wabi-Tunnel-Key: {KEY}")]).await.starts_with("HTTP/1.1 200"));
        let referer = format!("Referer: http://127.0.0.1:{}{}", it.door.port(), keyed("/style.css"));
        assert!(it.ask(&keyed("/font"), &[&referer]).await.starts_with("HTTP/1.1 200"));
        let asked = it.asked();
        assert_eq!(asked.len(), 2);
        assert!(asked.iter().all(|request| !request.contains(KEY)), "{asked:?}");
    }

    #[tokio::test]
    async fn a_redirect_keeps_the_key_and_is_never_followed_here() {
        let it = setup(true).await;
        let moved = it.ask(&keyed("/moved"), &[]).await.to_lowercase();
        assert!(moved.contains(&format!("location: {}\r\n", keyed("/there?a=1"))), "{moved}");
        assert!(it.ask("/moved", &[]).await.to_lowercase().contains("location: /there?a=1\r\n"));
        let elsewhere = it.ask(&keyed("/elsewhere"), &[]).await.to_lowercase();
        assert!(elsewhere.contains("location: http://other.example/x\r\n"), "{elsewhere}");
        assert_eq!(it.asked().len(), 3);
        // Written with the name the server is dialled by.
        let onward = |location: &str| onward(&location.parse().unwrap(), "server.tailcat:80", "k").map(|v| v.to_str().unwrap().to_string());
        assert_eq!(onward("http://server.tailcat:80/a").as_deref(), Some("/_wabi-tunnel/k/a"));
        assert_eq!(onward("http://server.tailcat:80").as_deref(), Some("/_wabi-tunnel/k/"));
        assert_eq!(onward("http://server.tailcat:8080/a"), None);
        assert_eq!(onward("//other.example/a"), None);
    }
}
