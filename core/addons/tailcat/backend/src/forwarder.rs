//! Loopback tagging forwarder for Tailcat pipe ingress.
//!
//! `tailcat serve <port>` forwards connections to `localhost:<same port>`, so
//! the pipe cannot be distinguished by port. This forwarder listens on the
//! pipe port and proxies to the real wabi-server port, injecting:
//!   - `x-wabi-pipe-auth: <token>`   — startup-generated random secret; only
//!     in-process holders can mint it, so public clients cannot spoof pipe
//!     identity to dodge per-IP policies.
//!   - `x-wabi-pipe-client: <addr>`  — the pipe client's loopback source
//!     socket address for diagnostics. Rate policies use only its IP,
//!     scoped to this authenticated transport; changing connection ports
//!     cannot provide a fresh allowance. The listener exposes no stable
//!     remote member identity, so members share this creation quota.
//!
//! What a caller says about other proxies (`x-forwarded-for` and its like) ends
//! here too: nobody stands between this hop and the server.
//!
//! Takes both of this computer's own addresses (`on_this_computer`): the program
//! hands over to `localhost`, and tries `::1` before 127.0.0.1. Websockets (socket.io) tunnel via hyper upgrades.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::task::Poll;

use bytes::Bytes;
use http::{header, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::sync::{watch, Notify};

pub const PIPE_AUTH_HEADER: &str = "x-wabi-pipe-auth";
pub const PIPE_CLIENT_HEADER: &str = "x-wabi-pipe-client";

/// Says which requests a door lets through; the others never reach the server.
pub type Gate = fn(&http::Method, &str) -> bool;

type BoxBody = http_body_util::combinators::BoxBody<Bytes, hyper::Error>;

fn empty() -> BoxBody {
    http_body_util::Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

fn refused() -> Response<BoxBody> {
    let said = Bytes::from_static(br#"{"error":"An invitation opens only what joining needs"}"#);
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(http_body_util::Full::new(said).map_err(|never| match never {}).boxed())
        .expect("static response")
}

/// Headers that must not be forwarded verbatim between the two HTTP hops,
/// EXCEPT `connection`/`upgrade` when an upgrade is in flight (websocket).
fn is_hop_by_hop(name: &http::HeaderName, upgrading: bool) -> bool {
    if upgrading && (name == header::CONNECTION || name == header::UPGRADE) {
        return false;
    }
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// What only a proxy in front of the server may say. The app on the other side is none.
fn names_another_proxy(name: &http::HeaderName) -> bool {
    let name = name.as_str();
    name.starts_with("x-forwarded-")
        || matches!(
            name,
            "forwarded" | "x-real-ip" | "x-client-ip" | "true-client-ip" | "cf-connecting-ip"
        )
}

/// This port on both of this computer's own addresses, so that nobody else can hold
/// the one this forwarder does not. A computer without `::1` has one only. Port 0
/// takes any that is free on both.
pub async fn on_this_computer(port: u16) -> std::io::Result<Vec<TcpListener>> {
    let mut tries = 0;
    loop {
        let first = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
        match TcpListener::bind((Ipv6Addr::LOCALHOST, first.local_addr()?.port())).await {
            Ok(second) => return Ok(vec![first, second]),
            // Linux, macOS and Windows say "no such kind of address" in numbers of their own.
            Err(error) if error.kind() == std::io::ErrorKind::AddrNotAvailable
                || matches!(error.raw_os_error(), Some(97 | 47 | 10047)) =>
            {
                tracing::debug!("[tailcat] this computer has no ::1 ({error})");
                return Ok(vec![first]);
            }
            Err(error) => {
                tries += 1;
                if port != 0 || tries == 20 {
                    return Err(error);
                }
            }
        }
    }
}

async fn next_caller(listeners: &[TcpListener]) -> std::io::Result<(tokio::net::TcpStream, SocketAddr)> {
    std::future::poll_fn(|cx| {
        for listener in listeners {
            if let Poll::Ready(caller) = listener.poll_accept(cx) {
                return Poll::Ready(caller);
            }
        }
        Poll::Pending
    })
    .await
}

/// Closes whatever comes, until `shutdown` is dropped.
async fn turn_away(listeners: &[TcpListener], mut shutdown: watch::Receiver<bool>) -> anyhow::Result<()> {
    loop {
        tokio::select! {
            told = shutdown.changed() => if told.is_err() { return Ok(()) },
            caller = next_caller(listeners) => if caller.is_err() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            },
        }
    }
}

/// Run the forwarder until the shutdown watch fires and is dropped (`run_gated`).
pub async fn run(
    listen: SocketAddr,
    target: SocketAddr,
    pipe_auth_token: String,
    shutdown: watch::Receiver<bool>,
) -> anyhow::Result<()> {
    let listener = TcpListener::bind(listen).await?;
    run_listener(listener, target, pipe_auth_token, shutdown).await
}

pub async fn run_listener(
    listener: TcpListener,
    target: SocketAddr,
    pipe_auth_token: String,
    shutdown: watch::Receiver<bool>,
) -> anyhow::Result<()> {
    run_gated(vec![listener], target, pipe_auth_token, None, Arc::default(), shutdown).await
}

/// `run_listener`, for a door that lets only some requests through. `hang_up`
/// ends every connection that is open and goes on taking new ones.
///
/// `shutdown` has two steps. With `true` every connection ends and every new one is
/// closed at once, but the port stays taken; it is let go when the sender is dropped.
/// The program hands over to this port for as long as it runs, so it has to end in between.
pub async fn run_gated(
    listeners: Vec<TcpListener>,
    target: SocketAddr,
    pipe_auth_token: String,
    gate: Option<Gate>,
    hang_up: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) -> anyhow::Result<()> {
    tracing::info!(
        "[tailcat] tagging forwarder listening on {} -> {target}",
        listeners.iter().filter_map(|one| one.local_addr().ok()).map(|at| at.to_string()).collect::<Vec<_>>().join(" and ")
    );
    let client: Client<HttpConnector, BoxBody> = Client::builder(TokioExecutor::new()).build_http();
    // Every connection ends when this is sent, or dropped.
    let (mut end, mut ended) = watch::channel(false);
    loop {
        tokio::select! {
            told = shutdown.changed() => {
                if told.is_err() {
                    return Ok(());
                }
                if *shutdown.borrow() {
                    let _ = end.send(true);
                    return turn_away(&listeners, shutdown).await;
                }
            }
            _ = hang_up.notified() => {
                let _ = end.send(true);
                (end, ended) = watch::channel(false);
            }
            accepted = next_caller(&listeners) => {
                let (stream, peer) = match accepted {
                    Ok(v) => v,
                    Err(e) => {
                        tracing::warn!("[tailcat] forwarder accept error: {e}");
                        continue;
                    }
                };
                let client = client.clone();
                let token = pipe_auth_token.clone();
                // No trailing slash: request paths arrive absolute ("/api/...")
                // and a "//api/..." double slash 404s in the target router.
                let target_http = format!("http://{target}");
                let mut connection_stop = ended.clone();
                let request_stop = ended.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req| {
                        let client = client.clone();
                        let token = token.clone();
                        let target_http = target_http.clone();
                        let request_stop = request_stop.clone();
                        async move {
                            if gate.is_some_and(|open| !open(req.method(), req.uri().path())) {
                                return Ok(refused());
                            }
                            Ok::<_, std::convert::Infallible>(
                                proxy_with_shutdown(client, target_http, token, peer, req, request_stop).await,
                            )
                        }
                    });
                    // with_upgrades() is required for socket.io websockets.
                    tokio::select! {
                        _ = connection_stop.changed() => {},
                        _ = async { let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), service).with_upgrades().await; } => {}
                    }
                });
            }
        }
    }
}

#[cfg(test)]
async fn proxy(
    client: Client<HttpConnector, BoxBody>,
    target: String,
    token: String,
    peer: SocketAddr,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let (keep, shutdown) = watch::channel(false);
    tokio::spawn(async move {
        keep.closed().await;
    });
    proxy_with_shutdown(client, target, token, peer, req, shutdown).await
}

async fn proxy_with_shutdown(
    client: Client<HttpConnector, BoxBody>,
    target: String,
    token: String,
    peer: SocketAddr,
    req: Request<Incoming>,
    shutdown: watch::Receiver<bool>,
) -> Response<BoxBody> {
    match proxy_inner(client, &target, &token, peer, req, shutdown).await {
        Ok(res) => res,
        Err(e) => {
            tracing::warn!("[tailcat] forwarder proxy error: {e}");
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(empty())
                .expect("static response")
        }
    }
}

async fn proxy_inner(
    client: Client<HttpConnector, BoxBody>,
    target: &str,
    token: &str,
    peer: SocketAddr,
    req: Request<Incoming>,
    mut shutdown: watch::Receiver<bool>,
) -> anyhow::Result<Response<BoxBody>> {
    let (mut parts, body) = req.into_parts();

    // Retain the downstream request's upgrade handle. A newly constructed
    // response does not contain it, and the upstream client owns a separate
    // upgrade handle for its connection.
    let server_upgrade = parts.extensions.remove::<OnUpgrade>();
    let upgrading = server_upgrade.is_some();

    let path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let uri: http::Uri = format!("{target}{path}").parse()?;

    let mut builder = Request::builder()
        .method(parts.method.clone())
        .uri(uri)
        .header(
            header::HOST,
            target.trim_start_matches("http://").trim_end_matches('/'),
        );
    for (name, value) in parts.headers.iter() {
        // These tags belong to this trusted hop. Appending after a caller's
        // values leaves duplicates, and HeaderMap::get reads the first one.
        if is_hop_by_hop(name, upgrading)
            || name == header::HOST
            || name == PIPE_AUTH_HEADER
            || name == PIPE_CLIENT_HEADER
            || names_another_proxy(name)
        {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder = builder
        .header(PIPE_AUTH_HEADER, token)
        .header(PIPE_CLIENT_HEADER, peer.to_string());

    let creq = builder.body(body.boxed())?;

    let mut cres = client.request(creq).await?;
    let is_101 = cres.status() == StatusCode::SWITCHING_PROTOCOLS;
    let client_upgrade: Option<OnUpgrade> = if is_101 {
        cres.extensions_mut().remove::<OnUpgrade>()
    } else {
        None
    };

    let (rparts, rbody) = cres.into_parts();
    let mut rb = Response::builder().status(rparts.status);
    for (name, value) in rparts.headers.iter() {
        if is_hop_by_hop(name, is_101) {
            continue;
        }
        rb = rb.header(name, value);
    }
    let res = rb.body(if is_101 { empty() } else { rbody.boxed() })?;

    if is_101 {
        if let (Some(su), Some(cu)) = (server_upgrade, client_upgrade) {
            tokio::spawn(async move {
                match tokio::try_join!(su, cu) {
                    Ok((server_io, client_io)) => {
                        let mut server_io = TokioIo::new(server_io);
                        let mut client_io = TokioIo::new(client_io);
                        tokio::select! {
                            _ = shutdown.changed() => {},
                            result = copy_bidirectional(&mut server_io, &mut client_io) => {
                                if let Err(e) = result { tracing::debug!("[tailcat] upgraded tunnel closed: {e}"); }
                            }
                        }
                    }
                    Err(e) => {
                        tracing::warn!("[tailcat] upgrade bridging failed: {e}");
                    }
                }
            });
        }
    }

    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use hyper::body::Incoming as IncomingBody;
    use hyper::service::service_fn;

    /// Target server that echoes back the pipe headers it received.
    async fn echo_headers_target() -> anyhow::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let handle = tokio::spawn(async move {
            loop {
                let (stream, _) = match listener.accept().await {
                    Ok(v) => v,
                    Err(_) => return,
                };
                tokio::spawn(async move {
                    let service = service_fn(|req: Request<IncomingBody>| async move {
                        let (parts, body) = req.into_parts();
                        let _bytes = body.collect().await;
                        let auth = parts
                            .headers
                            .get(PIPE_AUTH_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("<missing>")
                            .to_string();
                        let client = parts
                            .headers
                            .get(PIPE_CLIENT_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("<missing>")
                            .to_string();
                        let auth = if parts.headers.contains_key("x-forwarded-for") { format!("<proxied>{auth}") } else { auth };
                        // Echo the path too: a forwarder that mangles the
                        // path (e.g. double slash) must fail this test.
                        let path = parts.uri.path().to_string();
                        Ok::<_, std::convert::Infallible>(Response::new(
                            http_body_util::Full::<Bytes>::from(format!("{auth}|{client}|{path}"))
                                .boxed(),
                        ))
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Ok((addr, handle))
    }

    /// Before the listener behind it starts again: whoever is connected hears
    /// it at once, and can come straight back.
    #[tokio::test]
    async fn hanging_up_ends_what_is_open_and_lets_the_next_one_in() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (target, _target_task) = echo_headers_target().await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hang_up = Arc::new(Notify::new());
        let (_stop, stopped) = watch::channel(false);
        tokio::spawn(run_gated(vec![listener], target, "token".into(), None, hang_up.clone(), stopped));
        for _ in 0..2 {
            let mut open = tokio::net::TcpStream::connect(address).await.unwrap();
            open.write_all(b"GET /x HTTP/1.1\r\nhost: a\r\n\r\n").await.unwrap();
            let mut answer = [0u8; 12];
            open.read_exact(&mut answer).await.unwrap();
            assert_eq!(&answer, b"HTTP/1.1 200");
            hang_up.notify_one();
            let mut rest = Vec::new();
            let end = tokio::time::timeout(std::time::Duration::from_secs(5), open.read_to_end(&mut rest));
            assert!(end.await.is_ok(), "the connection stayed open");
        }
    }

    /// The program behind it may still run for a moment, and nobody else gets what it brings.
    #[tokio::test]
    async fn told_to_stop_it_turns_everybody_away_and_keeps_the_port_until_it_is_dropped() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (target, _target_task) = echo_headers_target().await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = watch::channel(false);
        let forwarder = tokio::spawn(run_gated(vec![listener], target, "token".into(), None, Arc::default(), stopped));
        let mut open = tokio::net::TcpStream::connect(address).await.unwrap();
        open.write_all(b"GET /x HTTP/1.1\r\nhost: a\r\n\r\n").await.unwrap();
        let mut answer = [0u8; 12];
        open.read_exact(&mut answer).await.unwrap();
        stop.send(true).unwrap();
        for mut caller in [open, tokio::net::TcpStream::connect(address).await.unwrap()] {
            let _ = caller.write_all(b"GET /x HTTP/1.1\r\nhost: a\r\n\r\n").await;
            let mut rest = Vec::new();
            let end = tokio::time::timeout(std::time::Duration::from_secs(5), caller.read_to_end(&mut rest));
            end.await.expect("the connection stayed open").ok();
            assert!(!String::from_utf8_lossy(&rest).contains("HTTP/1.1"), "nothing is answered any more");
        }
        assert!(TcpListener::bind(address).await.is_err(), "the port stays taken");
        drop(stop);
        tokio::time::timeout(std::time::Duration::from_secs(5), forwarder).await.unwrap().unwrap().unwrap();
        TcpListener::bind(address).await.expect("the port is free");
    }

    /// `localhost` is tried at `::1` first, so that one has to be this forwarder's too.
    #[tokio::test]
    async fn both_own_addresses_lead_to_this_server_or_the_port_is_refused() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).await.is_err() {
            return;
        }
        let (target, _target_task) = echo_headers_target().await.unwrap();
        let listeners = on_this_computer(0).await.unwrap();
        let port = listeners[0].local_addr().unwrap().port();
        let (_stop, stopped) = watch::channel(false);
        tokio::spawn(run_gated(listeners, target, "token".into(), None, Arc::default(), stopped));
        for address in [SocketAddr::from((Ipv4Addr::LOCALHOST, port)), SocketAddr::from((Ipv6Addr::LOCALHOST, port))] {
            let mut open = tokio::net::TcpStream::connect(address).await.unwrap();
            open.write_all(b"GET /x HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n").await.unwrap();
            let mut answer = String::new();
            open.read_to_string(&mut answer).await.unwrap();
            assert!(answer.contains(&format!("token|{}", address.ip()).replace("::1", "[::1]")), "{answer}");
        }
        let held = loop {
            let held = TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).await.unwrap();
            let port = held.local_addr().unwrap().port();
            if TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.is_ok() {
                break held;
            }
        };
        assert!(on_this_computer(held.local_addr().unwrap().port()).await.is_err(), "somebody else has half of it");
    }

    #[test]
    fn only_a_proxy_of_the_server_may_name_an_address() {
        for (name, drop) in [
            ("x-forwarded-for", true),
            ("X-Forwarded-Proto", true),
            ("forwarded", true),
            ("x-real-ip", true),
            ("cf-connecting-ip", true),
            ("authorization", false),
            ("x-forward", false),
        ] {
            assert_eq!(names_another_proxy(&name.parse().unwrap()), drop, "{name}");
        }
    }

    #[tokio::test]
    async fn forwarder_injects_pipe_headers() {
        let (target, _target_task) = echo_headers_target().await.unwrap();
        let fwd_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fwd_addr = fwd_listener.local_addr().unwrap();
        drop(fwd_listener); // free the port for the forwarder to bind

        let (tx, rx) = watch::channel(false);
        let token = "test-token-123".to_string();
        let fwd = tokio::spawn(run(fwd_addr, target, token.clone(), rx));

        // Give the forwarder a moment to bind.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        let client: Client<HttpConnector, BoxBody> =
            Client::builder(TokioExecutor::new()).build_http();
        let res = client
            .request(
                Request::builder()
                    .uri(format!("http://{fwd_addr}/probe"))
                    .header(PIPE_AUTH_HEADER, "caller-forged-token")
                    .header(PIPE_CLIENT_HEADER, "caller-chosen-identity")
                    .header("x-forwarded-for", "198.51.100.1")
                    .body(empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("test-token-123|127.0.0.1:"), "got: {text}");
        assert!(
            text.ends_with("|/probe"),
            "path must be preserved, got: {text}"
        );

        drop(tx);
        let _ = fwd.await;
    }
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
        let forwarder = tokio::spawn(async move {
            let (stream, peer) = proxy_listener.accept().await.unwrap();
            let client: Client<HttpConnector, BoxBody> =
                Client::builder(TokioExecutor::new()).build_http();
            let target = format!("http://{target}");
            let service = service_fn(move |req| {
                let client = client.clone();
                let target = target.clone();
                async move {
                    Ok::<_, std::convert::Infallible>(
                        proxy(client, target, "upgrade-test-token".into(), peer, req).await,
                    )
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
            client.write_all(b"GET /upgrade HTTP/1.1\r\nHost: localhost\r\nConnection: upgrade\r\nUpgrade: wabi-test\r\n\r\n").await.unwrap();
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
