//! How many connections the server keeps open, how long a new one may take to ask for something,
//! and when a silent one ends. Each one takes a file number of the process, and the database needs some too.

use std::{
    collections::HashMap,
    future::Future,
    io,
    net::{IpAddr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use axum::{
    extract::{connect_info::Connected, ConnectInfo, Request},
    serve::{IncomingStream, Listener},
    Router,
};
use crate::rate_limit::TrustedProxyConfig;
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    time::{Instant, Sleep},
};

const MOST: usize = 10_000;
/// From one address on the internet. A school or an office shares one, and an app has a handful.
const MOST_OF_ONE: usize = 1_000;
/// The head of the first request has to be there by then, also on a bad line.
const ASKS_WITHIN: Duration = Duration::from_secs(60);
/// No byte in either direction. Live connections send a sign of life at least twice a minute, and
/// a request that is answered later than this has been given up long ago.
const SILENT: Duration = Duration::from_secs(60 * 60);
/// The other end takes nothing of what waits for it. About as long as the system waits for a
/// line that is gone, so a bad line is not cut any sooner than it was.
#[cfg(target_os = "linux")]
const TAKES_NOTHING: Duration = Duration::from_secs(15 * 60);
#[cfg(unix)]
const OPEN_FILES: u64 = 65_536;

/// Let the process open as many files as the system allows it, and say how many that is.
fn open_files() -> usize {
    #[cfg(unix)]
    {
        let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: both calls get a valid pointer to `limit` and keep nothing of it.
        unsafe {
            if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) != 0 {
                return 1024;
            }
            // macOS says "no limit" and takes no more than 10,240.
            for wanted in [OPEN_FILES, 10_240] {
                let wanted = (wanted as libc::rlim_t).min(limit.rlim_max);
                if wanted <= limit.rlim_cur {
                    break;
                }
                let more = libc::rlimit { rlim_cur: wanted, rlim_max: limit.rlim_max };
                if libc::setrlimit(libc::RLIMIT_NOFILE, &more) == 0 {
                    return wanted as usize;
                }
            }
        }
        usize::try_from(limit.rlim_cur).unwrap_or(usize::MAX)
    }
    #[cfg(not(unix))]
    usize::MAX
}

/// The system ends the connection when nothing that waits for the other end gets there for so
/// long. One that takes it slowly goes on for as long as it needs.
#[cfg(target_os = "linux")]
fn end_when_nothing_is_taken(stream: &TcpStream, after: Duration) {
    use std::os::fd::AsRawFd;
    let after = libc::c_uint::try_from(after.as_millis()).unwrap_or(libc::c_uint::MAX);
    // SAFETY: the socket is open, and the call reads only `after`, with its own length.
    let set = unsafe {
        libc::setsockopt(stream.as_raw_fd(), libc::IPPROTO_TCP, libc::TCP_USER_TIMEOUT, (&raw const after).cast(), size_of::<libc::c_uint>() as libc::socklen_t)
    };
    if set != 0 {
        tracing::debug!("no time limit for a connection that takes nothing: {}", io::Error::last_os_error());
    }
}

/// Open connections, all together and from each address on the internet.
#[derive(Default)]
struct Open(Mutex<(usize, HashMap<IpAddr, usize>)>);

/// Whom a connection counts for. `None`: the address says nothing about who it is, because it is
/// this machine or the network at home, where a proxy or a container stands for everybody.
fn counted(address: IpAddr) -> Option<IpAddr> {
    match address.to_canonical() {
        IpAddr::V4(ip) => {
            let [first, second, ..] = ip.octets();
            let shared = first == 100 && (64..128).contains(&second);
            (!(ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || shared)).then_some(IpAddr::V4(ip))
        }
        IpAddr::V6(ip) => {
            // One line gets a /64, and many get a whole /56.
            let [a, b, c, d, ..] = ip.segments();
            let home = ip.is_loopback() || ip.is_unspecified() || a & 0xfe00 == 0xfc00 || a & 0xffc0 == 0xfe80;
            (!home).then_some(IpAddr::V6(Ipv6Addr::new(a, b, c, d & 0xff00, 0, 0, 0, 0)))
        }
    }
}

struct Place {
    open: Arc<Open>,
    who: Option<IpAddr>,
}

impl Open {
    fn enter(self: &Arc<Self>, who: Option<IpAddr>, most: usize, most_of_one: usize) -> Option<Place> {
        let mut open = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if open.0 >= most || who.is_some_and(|who| open.1.get(&who).is_some_and(|theirs| *theirs >= most_of_one)) {
            return None;
        }
        open.0 += 1;
        if let Some(who) = who {
            *open.1.entry(who).or_default() += 1;
        }
        Some(Place { open: self.clone(), who })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut open = self.open.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        open.0 -= 1;
        if let Some(who) = self.who {
            if let Some(theirs) = open.1.get_mut(&who) {
                *theirs -= 1;
                if *theirs == 0 {
                    open.1.remove(&who);
                }
            }
        }
    }
}

/// A listener that closes what is too much. Serve it with `peers`.
pub struct Connections<L> {
    listener: L,
    /// They stand for everybody behind them.
    proxies: TrustedProxyConfig,
    open: Arc<Open>,
    most: usize,
    most_of_one: usize,
    within: Duration,
    silent: Duration,
}

impl<L> Connections<L> {
    pub fn new(listener: L) -> Self {
        // The rest is for files, the database and connections to other servers.
        let most = (open_files() / 4 * 3).min(MOST);
        Self { listener, proxies: TrustedProxyConfig::from_env(), open: Default::default(), most, most_of_one: (most / 4).min(MOST_OF_ONE), within: ASKS_WITHIN, silent: SILENT }
    }
}

impl<L: Listener<Io = TcpStream, Addr = SocketAddr>> Listener for Connections<L> {
    type Io = Connection;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Connection, SocketAddr) {
        loop {
            let (stream, address) = self.listener.accept().await;
            let who = counted(address.ip()).filter(|_| !self.proxies.trusts(address.ip()));
            if let Some(place) = self.open.enter(who, self.most, self.most_of_one) {
                let asks = Some((Box::pin(tokio::time::sleep(self.within)), None));
                #[cfg(target_os = "linux")]
                end_when_nothing_is_taken(&stream, TAKES_NOTHING);
                let silence = Silence { most: self.silent, last: Instant::now(), end: Box::pin(tokio::time::sleep(self.silent)) };
                return (Connection { stream, asks, silence, _place: place }, address);
            }
            tracing::debug!("a connection was closed: too many are open");
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}

/// The address at the other end, for `peers`.
#[derive(Clone)]
pub struct Peer(SocketAddr);

impl<L: Listener<Io = TcpStream, Addr = SocketAddr>> Connected<IncomingStream<'_, Connections<L>>> for Peer {
    fn connect_info(stream: IncomingStream<'_, Connections<L>>) -> Self {
        Self(*stream.remote_addr())
    }
}

/// The app as `Connections` serves it. Its handlers ask for `ConnectInfo<SocketAddr>`.
pub fn peers(app: Router) -> axum::extract::connect_info::IntoMakeServiceWithConnectInfo<Router, Peer> {
    app.layer(axum::middleware::map_request(|ConnectInfo(Peer(address)): ConnectInfo<Peer>, mut request: Request| async move {
        request.extensions_mut().insert(ConnectInfo(address));
        request
    }))
    .into_make_service_with_connect_info::<Peer>()
}

pub struct Connection {
    stream: TcpStream,
    /// Until the head of the first request has ended with an empty line: when it has to be there,
    /// and whether the last byte ended a line of it.
    asks: Option<(Pin<Box<Sleep>>, Option<bool>)>,
    silence: Silence,
    _place: Place,
}

struct Silence {
    most: Duration,
    /// When a byte came or went last.
    last: Instant,
    end: Pin<Box<Sleep>>,
}

impl Silence {
    /// Whether it lasted too long. Wakes the task when it is time to ask again.
    fn is_over(&mut self, cx: &mut Context<'_>) -> bool {
        while self.end.as_mut().poll(cx).is_ready() {
            let end = self.last + self.most;
            if end <= Instant::now() {
                return true;
            }
            self.end.as_mut().reset(end);
        }
        false
    }

    fn written(&mut self, wrote: Poll<io::Result<usize>>) -> Poll<io::Result<usize>> {
        if matches!(wrote, Poll::Ready(Ok(bytes)) if bytes > 0) {
            self.last = Instant::now();
        }
        wrote
    }
}

/// Whether there is an empty line in what came. `ended` is kept from one part to the next. It is
/// `None` until the request begins: line ends before that ask for nothing.
fn empty_line(bytes: &[u8], ended: &mut Option<bool>) -> bool {
    for byte in bytes {
        match byte {
            b'\n' if *ended == Some(true) => return true,
            b'\n' => *ended = ended.map(|_| true),
            b'\r' => {}
            _ => *ended = Some(false),
        }
    }
    false
}

impl AsyncRead for Connection {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        if let Some((until, _)) = &mut this.asks {
            if until.as_mut().poll(cx).is_ready() {
                return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
            }
        }
        let before = buf.filled().len();
        let read = Pin::new(&mut this.stream).poll_read(cx, buf);
        if buf.filled().len() > before {
            this.silence.last = Instant::now();
        } else if read.is_pending() && this.silence.is_over(cx) {
            return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        }
        if let Some((_, ended)) = &mut this.asks {
            if empty_line(&buf.filled()[before..], ended) {
                this.asks = None;
            }
        }
        read
    }
}

impl AsyncWrite for Connection {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
        let wrote = Pin::new(&mut self.stream).poll_write(cx, bytes);
        self.silence.written(wrote)
    }

    fn poll_write_vectored(mut self: Pin<&mut Self>, cx: &mut Context<'_>, parts: &[io::IoSlice<'_>]) -> Poll<io::Result<usize>> {
        let wrote = Pin::new(&mut self.stream).poll_write_vectored(cx, parts);
        self.silence.written(wrote)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

    #[test]
    fn one_address_on_the_internet_has_its_share_and_home_has_none() {
        let open = Arc::new(Open::default());
        let enter = |address: &str| open.enter(counted(address.parse().unwrap()), 8, 2);
        let first = enter("203.0.113.7").unwrap();
        let _second = enter("::ffff:203.0.113.7").unwrap();
        assert!(enter("203.0.113.7").is_none());
        let _line = [enter("2001:db8::1").unwrap(), enter("2001:db8:0:2::2").unwrap()];
        assert!(enter("2001:db8::3").is_none());
        drop(first);
        let _again = enter("203.0.113.7").unwrap();
        let _home: Vec<_> = ["127.0.0.1", "172.17.0.1", "100.100.1.1", "fd00::1"].map(|address| enter(address).unwrap()).into();
        assert!(enter("192.168.1.2").is_none(), "eight are open");
    }

    #[tokio::test]
    async fn a_proxy_that_is_trusted_has_no_share_of_its_own() {
        struct From(IpAddr);
        impl Listener for From {
            type Io = TcpStream;
            type Addr = SocketAddr;
            async fn accept(&mut self) -> (TcpStream, SocketAddr) {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let stream = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
                (stream, SocketAddr::new(self.0, 4000))
            }
            fn local_addr(&self) -> io::Result<SocketAddr> { unimplemented!() }
        }
        for (address, trusted) in [("203.0.113.7", true), ("203.0.113.8", false)] {
            let mut connections = Connections {
                listener: From(address.parse().unwrap()),
                proxies: TrustedProxyConfig::from_trusted_proxies(vec!["203.0.113.7/32".parse().unwrap()]),
                open: Default::default(), most: 10, most_of_one: 1, within: ASKS_WITHIN, silent: SILENT,
            };
            let _first = connections.accept().await;
            let second = tokio::time::timeout(Duration::from_millis(300), connections.accept()).await;
            assert_eq!(second.is_ok(), trusted, "{address}");
        }
    }

    async fn served(most: usize, within: Duration) -> SocketAddr {
        served_with(most, within, SILENT).await
    }

    async fn served_with(most: usize, within: Duration, silent: Duration) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let connections = Connections { listener, proxies: TrustedProxyConfig::from_trusted_proxies(Vec::new()), open: Default::default(), most, most_of_one: 1, within, silent };
        let parts = || futures::stream::unfold(0, |n| async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            (n < 10).then_some((Ok::<_, io::Error>("part "), n + 1))
        });
        let app = Router::new()
            .route("/", axum::routing::get(|ConnectInfo(peer): ConnectInfo<SocketAddr>| async move { peer.to_string() }))
            .route("/slow", axum::routing::get(move || async move { axum::body::Body::from_stream(parts()) }))
            .route("/take", axum::routing::post(|body: axum::body::Bytes| async move { format!("took {}", body.len()) }));
        tokio::spawn(async move { axum::serve(connections, peers(app)).await.unwrap() });
        address
    }

    async fn ask(line: &mut TcpStream) -> String {
        line.write_all(b"GET / HTTP/1.1\r\nhost: a\r\n\r\n").await.unwrap();
        let mut answer = vec![0; 4096];
        let read = line.read(&mut answer).await.unwrap_or(0);
        String::from_utf8_lossy(&answer[..read]).into_owned()
    }

    #[tokio::test]
    async fn a_connection_asks_in_time_and_then_stays() {
        let address = served(10, Duration::from_millis(600)).await;
        let (mut silent, mut lines, mut slow, mut asks) = (TcpStream::connect(address).await.unwrap(), TcpStream::connect(address).await.unwrap(), TcpStream::connect(address).await.unwrap(), TcpStream::connect(address).await.unwrap());
        lines.write_all(b"\r\n\r\n\r\n").await.unwrap();
        slow.write_all(b"GET / HTTP/1.1\r\nhost: a\r\n").await.unwrap();
        // The handlers still learn who asks.
        assert!(ask(&mut asks).await.contains(&asks.local_addr().unwrap().to_string()));
        for line in [&mut silent, &mut lines, &mut slow] {
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(10), line.read_to_end(&mut rest)).await.expect("still open");
            assert!(!rest.starts_with(b"HTTP/1.1 200"));
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(ask(&mut asks).await.starts_with("HTTP/1.1 200"));
    }

    #[tokio::test]
    async fn only_a_silent_connection_ends() {
        let address = served_with(10, Duration::from_secs(60), Duration::from_millis(800)).await;
        let mut silent = TcpStream::connect(address).await.unwrap();
        assert!(ask(&mut silent).await.starts_with("HTTP/1.1 200"));
        let asked = Instant::now();

        // Two seconds each: one takes an answer in parts, the other sends its request in parts.
        let takes = async {
            let mut line = TcpStream::connect(address).await.unwrap();
            line.write_all(b"GET /slow HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n").await.unwrap();
            let mut answer = String::new();
            line.read_to_string(&mut answer).await.unwrap();
            answer
        };
        let sends = async {
            let mut line = TcpStream::connect(address).await.unwrap();
            line.write_all(b"POST /take HTTP/1.1\r\nhost: a\r\nconnection: close\r\ncontent-length: 10\r\n\r\n").await.unwrap();
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(200)).await;
                line.write_all(b"a").await.unwrap();
            }
            let mut answer = String::new();
            line.read_to_string(&mut answer).await.unwrap();
            answer
        };
        let ends = async {
            let mut rest = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(10), silent.read_to_end(&mut rest)).await.expect("still open");
            asked.elapsed()
        };
        let (taken, sent, ended) = tokio::join!(takes, sends, ends);
        assert_eq!(taken.matches("part ").count(), 10, "{taken}");
        assert!(sent.ends_with("took 10"), "{sent}");
        assert!(ended >= Duration::from_millis(700), "{ended:?}");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_connection_that_takes_nothing_ends_and_a_slow_one_goes_on() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut answers = Vec::new();
        for slow in [false, true] {
            let mut takes = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
            let (mut stream, _) = listener.accept().await.unwrap();
            end_when_nothing_is_taken(&stream, Duration::from_secs(2));
            // More than the system keeps for a connection.
            let gives = async move { stream.write_all(&vec![0; 32 * 1024 * 1024]).await };
            // It stays open either way.
            let reads = async move {
                let mut some = vec![0; 1024 * 1024];
                for _ in 0..12 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    if slow {
                        let _ = takes.read(&mut some).await;
                    }
                }
                while slow && takes.read(&mut some).await.is_ok_and(|bytes| bytes > 0) {}
                std::future::pending::<()>().await;
                drop(takes);
            };
            answers.push(tokio::time::timeout(Duration::from_secs(60), async {
                tokio::select! {
                    given = gives => given,
                    _ = reads => unreachable!(),
                }
            }));
        }
        let mut answers = futures::future::join_all(answers).await.into_iter();
        assert!(answers.next().unwrap().expect("still waiting").is_err(), "it took nothing");
        answers.next().unwrap().expect("still waiting").unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn every_connection_has_that_limit() {
        use std::os::fd::AsRawFd;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut connections = Connections::new(listener);
        let (_line, (connection, _)) = tokio::join!(TcpStream::connect(address), connections.accept());
        let (mut limit, mut size) = (0 as libc::c_uint, size_of::<libc::c_uint>() as libc::socklen_t);
        // SAFETY: both pointers are valid during the call, and `size` is the length of `limit`.
        let answer = unsafe {
            libc::getsockopt(connection.stream.as_raw_fd(), libc::IPPROTO_TCP, libc::TCP_USER_TIMEOUT, (&raw mut limit).cast(), &mut size)
        };
        assert_eq!((answer, limit), (0, 900_000));
    }

    #[tokio::test]
    async fn a_place_is_free_again_when_a_connection_ends() {
        let address = served(1, Duration::from_secs(60)).await;
        let mut first = TcpStream::connect(address).await.unwrap();
        assert!(ask(&mut first).await.starts_with("HTTP/1.1 200"));
        assert_eq!(ask(&mut TcpStream::connect(address).await.unwrap()).await, "");
        drop(first);
        for _ in 0..200 {
            if ask(&mut TcpStream::connect(address).await.unwrap()).await.starts_with("HTTP/1.1 200") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("nobody gets in any more");
    }

    #[cfg(unix)]
    #[test]
    fn the_process_may_open_files() {
        assert!(open_files() >= 256);
    }
}
