//! The ws transport module is responsible for handling websocket connections
//! The only public function is [`new_req`] which is used to upgrade a http request to a websocket connection
//!
//! Other functions are used internally to handle the websocket connection through tasks and channels
//! and to handle upgrade from polling to ws

use std::{sync::Arc, time::Duration};

use bytes::Bytes;
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt, TryStreamExt,
};
use http::{request::Parts, HeaderValue, Request, Response, StatusCode};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    task::JoinHandle,
};
use tokio_tungstenite::{
    tungstenite::{
        self,
        handshake::derive_accept_key,
        protocol::{
            frame::{
                coding::{Data, OpCode},
                Frame,
            },
            Role, WebSocketConfig,
        },
        Message,
    },
    WebSocketStream,
};

use engineioxide_core::Sid;

use crate::{
    body::ResponseBody,
    config::EngineIoConfig,
    engine::EngineIo,
    errors::Error,
    handler::EngineIoHandler,
    packet::{OpenPacket, Packet},
    service::ProtocolVersion,
    service::TransportType,
    socket::bytes_of,
    visitor::{Line, Visitor},
    DisconnectReason, Socket,
};

/// How long a websocket may stay open after its session has ended.
const WS_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

/// The websocket library keeps the room that the longest frame took, so a long message goes out
/// in several. Whoever reads it gets one message.
const FRAME_BYTES: usize = 64 * 1024;

async fn feed<S>(
    tx: &mut SplitSink<WebSocketStream<S>, Message>,
    mut kind: Data,
    mut message: Bytes,
) -> Result<(), tungstenite::Error>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    loop {
        let piece = message.split_to(FRAME_BYTES.min(message.len()));
        let last = message.is_empty();
        tx.feed(Message::Frame(Frame::message(piece, OpCode::Data(kind), last)))
            .await?;
        if last {
            return Ok(());
        }
        kind = Data::Continue;
    }
}

/// Create a response for websocket upgrade
fn ws_response<B>(ws_key: &HeaderValue) -> Result<Response<ResponseBody<B>>, http::Error> {
    let derived = derive_accept_key(ws_key.as_bytes());
    let sec = derived.parse::<HeaderValue>().unwrap();
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(http::header::UPGRADE, HeaderValue::from_static("websocket"))
        .header(
            http::header::CONNECTION,
            HeaderValue::from_static("Upgrade"),
        )
        .header(http::header::SEC_WEBSOCKET_ACCEPT, sec)
        .body(ResponseBody::empty_response())
}

/// Upgrade a websocket request to create a websocket connection.
///
/// If a sid is provided in the query it means that is is upgraded from an existing HTTP polling request.
/// In this case the http polling request is closed and the SID is kept for the websocket
pub fn new_req<R: Send + 'static, B, H: EngineIoHandler>(
    engine: Arc<EngineIo<H>>,
    protocol: ProtocolVersion,
    sid: Option<Sid>,
    req: Request<R>,
) -> Result<Response<ResponseBody<B>>, Error> {
    let (parts, body) = req.into_parts();
    let req = Request::from_parts(parts.clone(), body);

    let ws_key = parts
        .headers
        .get("Sec-WebSocket-Key")
        .ok_or(Error::HttpErrorResponse(StatusCode::BAD_REQUEST))?
        .clone();

    tokio::spawn(async move {
        let conn = hyper::upgrade::on(req)
            .await
            .map(hyper_util::rt::TokioIo::new);
        let res = match conn {
            Ok(conn) => on_init(engine, conn, protocol, sid, parts).await,
            Err(_e) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("ws upgrade error: {}", _e);
                return;
            }
        };

        match res {
            Ok(_) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("ws closed")
            }
            Err(_e) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("ws closed with error: {:?}", _e)
            }
        }
    });

    Ok(ws_response(&ws_key)?)
}

/// Handle a websocket connection upgrade
///
/// Sends an open packet if it is not an upgrade from a polling request
///
/// Read packets from the websocket and handle them, it will block until the connection is closed
pub async fn on_init<H: EngineIoHandler, S>(
    engine: Arc<EngineIo<H>>,
    conn: S,
    protocol: ProtocolVersion,
    sid: Option<Sid>,
    req_data: Parts,
) -> Result<(), Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let ws_config = WebSocketConfig::default()
        .read_buffer_size(engine.config.ws_read_buffer_size)
        .max_message_size(Some(engine.config.ws_max_message_size))
        .max_frame_size(Some(engine.config.ws_max_message_size));
    let ws_init = move |socket: &Socket<H::Data>| {
        let line = Line::new(conn, Visitor::of(&socket.req_parts), socket.arriving.clone());
        WebSocketStream::from_raw_socket(line, Role::Server, Some(ws_config))
    };
    let (socket, ws) = if let Some(sid) = sid {
        match engine.get_socket(sid) {
            None => return Err(Error::UnknownSessionID(sid)),
            Some(socket) if socket.is_ws() => return Err(Error::Upgrade),
            Some(socket) => {
                // One at a time, as in the JavaScript server.
                let Some(_only) = socket.take_over() else { return Err(Error::Upgrade) };
                let mut ws = ws_init(&socket).await;
                let upgrade = upgrade_handshake::<H, _>(&socket, &mut ws);
                // As long as the client itself waits for a ping, and not less: on a weak line its
                // last answer over polling has to arrive first, and a client that is cut off in
                // between has stopped polling and stays silent until that time is over.
                let patience = engine.config.ping_interval + engine.config.ping_timeout;
                let upgraded = tokio::select! {
                    done = tokio::time::timeout(patience, upgrade) => {
                        done.unwrap_or(Err(Error::Upgrade))
                    }
                    _ = socket.over.cancelled() => Err(Error::Upgrade),
                };
                if let Err(e) = upgraded {
                    // First the open polling request ends, then the pings go on. A client that is
                    // stuck in the change does not ask again, so no ping makes it wait any longer.
                    socket.end_polling();
                    socket.stop_upgrade();
                    return Err(e);
                }
                (socket, ws)
            }
        }
    } else {
        let socket = engine.create_session(
            protocol,
            TransportType::Websocket,
            req_data,
            #[cfg(feature = "v3")]
            false,
        );
        #[cfg(feature = "tracing")]
        tracing::debug!("[sid={}] new websocket connection", socket.id);
        let mut ws = ws_init(&socket).await;
        init_handshake(socket.id, &mut ws, &engine.config).await?;
        socket
            .clone()
            .spawn_heartbeat(engine.config.ping_interval, engine.config.ping_timeout);
        (socket, ws)
    };
    let (tx, rx) = ws.split();
    let rx_handle = forward_to_socket::<H, _>(socket.clone(), tx);

    // When the session is over, what was said last still goes out and the client may answer the
    // goodbye. Then the connection ends, whatever the client does: one that neither reads nor
    // hangs up would otherwise keep its place and its buffers for as long as it likes.
    let over = async {
        socket.over.cancelled().await;
        tokio::time::sleep(WS_CLOSE_TIMEOUT).await;
    };
    tokio::select! {
        ended = forward_to_handler(&engine, rx, &socket) => match ended {
            Err(ref e) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("[sid={}] error when handling packet: {:?}", socket.id, e);
                engine.close_session(
                    socket.id,
                    Option::<DisconnectReason>::from(e).unwrap_or(DisconnectReason::TransportError),
                );
            }
            Ok(()) => engine.close_session(socket.id, DisconnectReason::TransportClose),
        },
        _ = over => {}
    }
    rx_handle.abort();
    rx_handle.await.ok();
    // Nobody reads the channel any more, so whoever waits for its end can go on.
    if let Ok(mut rx) = socket.internal_rx.try_lock() {
        rx.close();
    }
    Ok(())
}

/// Forwards all packets received from a websocket to a EngineIo [`Socket`]
async fn forward_to_handler<H: EngineIoHandler, S>(
    engine: &Arc<EngineIo<H>>,
    mut rx: SplitStream<WebSocketStream<S>>,
    socket: &Arc<Socket<H::Data>>,
) -> Result<(), Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    while let Some(msg) = rx.try_next().await? {
        socket.arriving.remove(usize::MAX);
        // After the end of the session only the client's goodbye counts.
        if socket.over.is_cancelled() && !msg.is_close() {
            continue;
        }
        match msg {
            Message::Text(msg) => match Packet::try_from(msg)? {
                Packet::Close => {
                    #[cfg(feature = "tracing")]
                    tracing::debug!("[sid={}] closing session", socket.id);
                    engine.close_session(socket.id, DisconnectReason::TransportClose);
                    break;
                }
                Packet::Pong | Packet::Ping => socket
                    .heartbeat_tx
                    .try_send(())
                    .map_err(|_| Error::HeartbeatTimeout),
                Packet::Message(msg) => {
                    socket.text_came(&msg);
                    engine.handler.on_message(msg, socket.clone());
                    Ok(())
                }
                p => return Err(Error::BadPacket(p)),
            },
            Message::Binary(mut data) => {
                if socket.protocol == ProtocolVersion::V3 && !data.is_empty() {
                    // The first byte is the message type, which we don't need.
                    data = data.split_off(1);
                }
                socket.admit_binary(data.len())?;
                engine.handler.on_binary(data, socket.clone());
                Ok(())
            }
            Message::Close(_) => break,
            _ => {
                #[cfg(feature = "tracing")]
                tracing::debug!("[sid={}] unexpected ws message", socket.id);
                Ok(())
            }
        }?
    }
    Ok(())
}

/// Forwards all packets waiting to be sent to the websocket
///
/// The websocket stream is flushed only when the internal channel is drained
fn forward_to_socket<H: EngineIoHandler, S>(
    socket: Arc<Socket<H::Data>>,
    mut tx: SplitSink<WebSocketStream<S>, Message>,
) -> JoinHandle<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    // Pipe between websocket and internal socket channel
    tokio::spawn(async move {
        // A polling request that was under way during the upgrade may still hold it.
        let mut internal_rx = socket.internal_rx.lock().await;

        // map a packet to a websocket message
        // It is declared as a macro rather than a closure to avoid ownership issues
        macro_rules! map_fn {
            ($item:ident) => {
                let res = match $item {
                    Packet::Binary(bin) | Packet::BinaryV3(bin) => {
                        if socket.protocol == ProtocolVersion::V3 {
                            // v3 protocol requires packet type as the first byte.
                            // This requires a new buffer. This is OK as it is only for the V3 protocol.
                            let mut buff = Vec::with_capacity(bin.len() + 1);
                            buff.push(0x04);
                            buff.extend(bin);
                            feed(&mut tx, Data::Binary, buff.into()).await
                        } else {
                            feed(&mut tx, Data::Binary, bin).await
                        }
                    }
                    Packet::Close => {
                        tx.send(Message::Close(None)).await.ok();
                        internal_rx.close();
                        break;
                    },
                    // A Noop Packet maybe sent by the server to upgrade from a polling connection
                    // In the case that the packet was not poll in time it will remain in the buffer and therefore
                    // it should be discarded here
                    Packet::Noop => Ok(()),
                    _ => {
                        let packet: String = $item.try_into().unwrap();
                        feed(&mut tx, Data::Text, packet.into()).await
                    }
                };
                if let Err(_e) = res {
                    #[cfg(feature = "tracing")]
                    tracing::debug!("[sid={}] error sending packet: {}", socket.id, _e);
                }
            };
        }

        while let Some(items) = internal_rx.recv().await {
            // They count until they are sent. What came before is, once the next is taken.
            let mut leaving = socket.queue.leaving(bytes_of(&items));
            for item in items {
                map_fn!(item);
            }
            // For every available packet we continue to send until the channel is drained
            while let Ok(items) = internal_rx.try_recv() {
                let next = socket.queue.leaving(bytes_of(&items));
                for item in items {
                    map_fn!(item);
                }
                leaving = next;
            }

            tx.flush().await.ok();
            drop(leaving);
        }
    })
}
/// Send a Engine.IO [`OpenPacket`] to initiate a websocket connection
async fn init_handshake<S>(
    sid: Sid,
    ws: &mut WebSocketStream<S>,
    config: &EngineIoConfig,
) -> Result<(), Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let packet = Packet::Open(OpenPacket::new(TransportType::Websocket, sid, config));
    ws.send(Message::Text(packet.into())).await?;
    Ok(())
}

/// Upgrade a session from a polling request to a websocket request.
///
/// Before upgrading the session the server should send a NOOP packet to any pending polling request.
///
/// ## Handshake :
/// ```text
/// CLIENT                                                 SERVER
///│                                                      │
///│   GET /engine.io/?EIO=4&transport=websocket&sid=...  │
///│ ───────────────────────────────────────────────────► │
///│  ◄─────────────────────────────────────────────────┘ │
///│            HTTP 101 (WebSocket handshake)            │
///│                                                      │
///│            -----  WebSocket frames -----             │
///│  ─────────────────────────────────────────────────►  │
///│                         2probe                       │ (ping packet)
///│  ◄─────────────────────────────────────────────────  │
///│                         3probe                       │ (pong packet)
///│  ─────────────────────────────────────────────────►  │
///│                         5                            │ (upgrade packet)
///│                                                      │
///│            -----  WebSocket frames -----             │
/// ```
#[cfg_attr(feature = "tracing", tracing::instrument(skip(socket, ws), fields(sid = socket.id.to_string())))]
async fn upgrade_handshake<H: EngineIoHandler, S>(
    socket: &Arc<Socket<H::Data>>,
    ws: &mut WebSocketStream<S>,
) -> Result<(), Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    #[cfg(feature = "tracing")]
    tracing::debug!("websocket connection upgrade");

    // Fetch the next packet from the ws stream, it should be a PingUpgrade packet
    let msg = match ws.next().await {
        Some(Ok(Message::Text(d))) => d,
        _ => Err(Error::Upgrade)?,
    };
    match Packet::try_from(msg)? {
        Packet::PingUpgrade => {
            socket.start_upgrade();
            // Respond with a PongUpgrade packet
            ws.send(Message::Text(Packet::PongUpgrade.into())).await?;
        }
        p => Err(Error::BadPacket(p))?,
    };

    // Fetch the next packet from the ws stream, it should be an Upgrade packet. Until then
    // send NOOP packets to any pending polling request so it closes gracefully.
    let mut again = tokio::time::interval(Duration::from_secs(1));
    let next = loop {
        tokio::select! {
            next = ws.next() => break next,
            _ = again.tick() => socket.end_polling(),
        }
    };
    let msg = match next {
        Some(Ok(Message::Text(d))) => d,
        Some(Ok(Message::Close(_))) => {
            #[cfg(feature = "tracing")]
            tracing::debug!("ws stream closed before upgrade");
            Err(Error::Upgrade)?
        }
        _ => {
            #[cfg(feature = "tracing")]
            tracing::debug!("unexpected ws message before upgrade");
            Err(Error::Upgrade)?
        }
    };
    match Packet::try_from(msg)? {
        Packet::Upgrade => {
            #[cfg(feature = "tracing")]
            tracing::debug!("ws upgraded successful")
        }
        p => Err(Error::BadPacket(p))?,
    };

    // wait for any polling connection to finish by waiting for the socket to be unlocked
    let _ = socket.internal_rx.lock().await;
    socket.upgrade_to_websocket();
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    };

    use engineioxide_core::Str;
    use tokio::{
        io::{duplex, AsyncReadExt, AsyncWriteExt, DuplexStream},
        sync::mpsc::error::TrySendError,
        time::{timeout, Instant},
    };

    use super::*;
    use crate::{may_be_left_out, must_arrive};

    const LONG: Duration = Duration::from_secs(600);

    #[derive(Debug, Default)]
    struct Handler {
        socket: Mutex<Option<Arc<Socket<()>>>>,
        over: AtomicUsize,
        pieces: AtomicUsize,
    }
    impl EngineIoHandler for Handler {
        type Data = ();
        fn on_connect(self: Arc<Self>, socket: Arc<Socket<()>>) {
            *self.socket.lock().unwrap() = Some(socket);
        }
        fn on_disconnect(&self, _: Arc<Socket<()>>, _: DisconnectReason) {
            self.over.fetch_add(1, Ordering::Relaxed);
        }
        fn on_message(self: &Arc<Self>, _: Str, _: Arc<Socket<()>>) {}
        fn on_binary(self: &Arc<Self>, _: Bytes, _: Arc<Socket<()>>) {
            self.pieces.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn engine() -> Arc<EngineIo<Handler>> {
        Arc::new(EngineIo::new(Arc::default(), EngineIoConfig::default()))
    }
    fn parts() -> Parts {
        Request::new(()).into_parts().0
    }
    fn socket(engine: &EngineIo<Handler>) -> Arc<Socket<()>> {
        engine.handler.socket.lock().unwrap().clone().unwrap()
    }
    /// The next thing a polling request is answered with. It takes the channel and waits.
    async fn answer(session: &Socket<()>) -> Packet {
        let mut channel = session.internal_rx.lock().await;
        let next = timeout(Duration::from_secs(2), channel.recv()).await;
        next.expect("left waiting").unwrap().pop().unwrap()
    }

    /// Opens a websocket. The client side is plain bytes, so that a test can send half a frame.
    fn connect(
        engine: &Arc<EngineIo<Handler>>,
        sid: Option<Sid>,
        buffer: usize,
    ) -> (DuplexStream, JoinHandle<Result<(), Error>>) {
        let (client, server) = duplex(buffer);
        let running = on_init(engine.clone(), server, ProtocolVersion::V4, sid, parts());
        (client, tokio::spawn(running))
    }

    const TEXT: u8 = 1;
    const BINARY: u8 = 2;
    const GOODBYE: u8 = 8;

    /// The head of a client's frame. Its mask is zero, so the payload goes out as it is.
    fn head(kind: u8, len: usize) -> Vec<u8> {
        let mut head = vec![0x80 | kind, 0x80 | 127];
        head.extend((len as u64).to_be_bytes());
        head.extend([0; 4]);
        head
    }
    async fn send(client: &mut DuplexStream, kind: u8, payload: &[u8]) {
        client.write_all(&head(kind, payload.len())).await.unwrap();
        client.write_all(payload).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_frame_that_announces_too_much_ends_the_connection() {
        let engine = engine();
        let (mut client, running) = connect(&engine, None, 4096);
        let too_much = engine.config.ws_max_message_size + 1;
        client.write_all(&head(BINARY, too_much)).await.unwrap();
        // At once, not only when a ping stays unanswered.
        let at_once = Duration::from_secs(1);
        timeout(at_once, client.read_to_end(&mut Vec::new())).await.expect("still open").unwrap();
        running.await.unwrap().unwrap();
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_never_hangs_up_is_cut_off_after_its_session() {
        let engine = engine();
        let (mut client, running) = connect(&engine, None, 4096);
        // Half a frame, so that the reader waits for the rest.
        client.write_all(&head(BINARY, 1024 * 1024)).await.unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        let ended = Instant::now();
        socket(&engine).emit("last words").unwrap();
        socket(&engine).close(DisconnectReason::ClosingServer);

        let mut heard = Vec::new();
        timeout(LONG, client.read_to_end(&mut heard)).await.expect("still open").unwrap();
        running.await.unwrap().unwrap();
        assert!(ended.elapsed() <= WS_CLOSE_TIMEOUT + Duration::from_secs(1));
        let last = heard.windows(11).any(|part| part == b"4last words");
        assert!(last, "what was said last still arrives");
        assert_eq!(heard[heard.len() - 2..], [0x88, 0], "and the goodbye");
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_message_goes_out_in_pieces() {
        async fn frame(client: &mut DuplexStream) -> (u8, Vec<u8>) {
            let kind = client.read_u8().await.unwrap();
            let len = match client.read_u8().await.unwrap() {
                126 => client.read_u16().await.unwrap() as usize,
                127 => client.read_u64().await.unwrap() as usize,
                short => short as usize,
            };
            let mut bytes = vec![0; len];
            client.read_exact(&mut bytes).await.unwrap();
            (kind, bytes)
        }
        let engine = engine();
        let (mut client, _running) = connect(&engine, None, 4096);
        assert_eq!(frame(&mut client).await.0, 0x80 | TEXT, "the hello");
        let text = "ภ".repeat(50_000);
        for said in [text.as_str(), "short"] {
            socket(&engine).emit(said.to_owned()).unwrap();
        }
        let mut pieces = vec![];
        while pieces.len() < 4 {
            let piece = frame(&mut client).await;
            // The ping of the heartbeat.
            if piece.1 != b"2" {
                pieces.push(piece);
            }
        }
        let heads: Vec<_> = pieces.iter().map(|(kind, bytes)| (*kind, bytes.len())).collect();
        let rest = 1 + text.len() - 2 * FRAME_BYTES;
        assert_eq!(heads, [(TEXT, FRAME_BYTES), (0, FRAME_BYTES), (0x80, rest), (0x80 | TEXT, 6)]);
        let whole: Vec<u8> = pieces.into_iter().take(3).flat_map(|(_, bytes)| bytes).collect();
        assert_eq!(whole, format!("4{text}").into_bytes());
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stopped_reading_is_cut_off_too() {
        let engine = engine();
        let (client, running) = connect(&engine, None, 256);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let socket = socket(&engine);
        while socket.emit("x".repeat(100_000)).is_ok() {
            tokio::task::yield_now().await;
        }
        socket.close(DisconnectReason::HeartbeatTimeout);
        timeout(LONG, running).await.expect("still open").unwrap().unwrap();
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 1);
        drop(client);
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_for_which_something_important_is_lost_has_to_come_back() {
        let engine = engine();
        let (mut client, running) = connect(&engine, None, 256);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let socket = socket(&engine);
        let say = |text: &'static str| socket.reserve().map(|permit| permit.emit(text.into()));

        // The client reads nothing. A call gets half of the queue, and what is lost of it is lost.
        let half = engine.config.max_buffer_size / 2;
        for _ in 0..half {
            may_be_left_out(async { say("sound") }).await.unwrap();
        }
        assert!(may_be_left_out(async { say("sound") }).await.is_err());
        for _ in 0..half {
            must_arrive(async { say("words") }).await.unwrap();
        }
        assert!(say("a dot turns green").is_err());
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 0);

        while say("more").is_ok() {}
        for _ in 0..3 {
            assert!(must_arrive(async { say("lost") }).await.is_err());
        }
        let mut heard = Vec::new();
        timeout(LONG, client.read_to_end(&mut heard)).await.expect("still open").unwrap();
        running.await.unwrap().unwrap();
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 1);
        assert_eq!(heard.windows(6).filter(|part| part == b"4words").count(), half, "what was waiting still arrives");
    }

    #[tokio::test(start_paused = true)]
    async fn after_the_session_only_the_goodbye_counts() {
        let engine = engine();
        let (mut client, running) = connect(&engine, None, 4096);
        send(&mut client, BINARY, b"x").await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        socket(&engine).close(DisconnectReason::ClosingServer);
        send(&mut client, BINARY, b"x").await;
        send(&mut client, TEXT, b"4too late").await;
        send(&mut client, GOODBYE, b"").await;
        timeout(Duration::from_secs(1), running).await.expect("still open").unwrap().unwrap();
        assert_eq!(engine.handler.pieces.load(Ordering::Relaxed), 1);
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_that_ended_takes_nothing_and_keeps_nobody_waiting() {
        let engine = engine();
        let (client, running) = connect(&engine, None, 4096);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let socket = socket(&engine);
        assert!(socket.reserve().is_ok());
        engine.close_session(socket.id, DisconnectReason::TransportClose);
        // The writer still holds the channel, so it is open. Yet nobody would hear it.
        assert!(!socket.is_closed());
        assert!(matches!(socket.reserve(), Err(TrySendError::Closed(()))));
        drop(client);
        timeout(Duration::from_secs(1), socket.closed()).await.expect("waits for good");
        running.await.unwrap().unwrap();
    }

    fn polling_session(engine: &Arc<EngineIo<Handler>>) -> Arc<Socket<()>> {
        engine.create_session(
            ProtocolVersion::V4,
            TransportType::Polling,
            parts(),
            #[cfg(feature = "v3")]
            false,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn an_upgrade_on_a_weak_line_gets_its_time() {
        let engine = engine();
        let session = polling_session(&engine);
        let (mut client, _running) = connect(&engine, Some(session.id), 4096);
        send(&mut client, TEXT, b"2probe").await;
        tokio::time::sleep(Duration::from_secs(40)).await;
        send(&mut client, TEXT, b"5").await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(session.is_ws() && !session.is_upgrading());
    }

    #[tokio::test(start_paused = true)]
    async fn an_upgrade_ends_every_polling_request_that_is_opened_meanwhile() {
        let engine = engine();
        let session = polling_session(&engine);
        let (mut client, _running) = connect(&engine, Some(session.id), 4096);
        send(&mut client, TEXT, b"2probe").await;
        for _ in 0..3 {
            assert_eq!(answer(&session).await, Packet::Noop);
        }
        // When nobody asks, one lies ready and no more.
        tokio::time::sleep(Duration::from_secs(20)).await;
        assert_eq!(answer(&session).await, Packet::Noop);
        assert!(session.internal_rx.lock().await.try_recv().is_err());

        send(&mut client, TEXT, b"5").await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(session.is_ws() && !session.is_upgrading());
    }

    #[tokio::test(start_paused = true)]
    async fn an_upgrade_that_breaks_off_ends_the_polling_request_before_the_next_ping() {
        let engine = engine();
        let session = polling_session(&engine);
        let interval = engine.config.ping_interval;
        session.clone().spawn_heartbeat(interval, engine.config.ping_timeout);
        assert_eq!(answer(&session).await, Packet::Ping);
        session.heartbeat_tx.try_send(()).unwrap();

        let (mut client, running) = connect(&engine, Some(session.id), 4096);
        send(&mut client, TEXT, b"2probe").await;
        tokio::time::sleep(interval + Duration::from_secs(5)).await;
        assert_eq!(answer(&session).await, Packet::Noop);
        drop(client);
        assert!(running.await.unwrap().is_err());
        // A client that stands still after this gives up when its own time is over. A ping that
        // answers its last request would start that time anew.
        assert_eq!(answer(&session).await, Packet::Noop);
        assert_eq!(answer(&session).await, Packet::Ping);
        assert!(session.is_http() && !session.is_upgrading());
    }

    #[tokio::test(start_paused = true)]
    async fn an_upgrade_over_the_time_of_a_ping_does_not_cost_that_ping() {
        let engine = engine();
        let session = polling_session(&engine);
        let interval = engine.config.ping_interval;
        session.clone().spawn_heartbeat(interval, engine.config.ping_timeout);
        let mut sent = session.internal_rx.lock().await;
        assert_eq!(sent.recv().await.unwrap()[..], [Packet::Ping]);
        session.heartbeat_tx.try_send(()).unwrap();

        session.start_upgrade();
        tokio::time::sleep(interval + Duration::from_secs(5)).await;
        assert!(sent.try_recv().is_err(), "no ping while the line changes");
        session.stop_upgrade();
        let next = timeout(Duration::from_secs(2), sent.recv()).await.expect("no ping");
        assert_eq!(next.unwrap()[..], [Packet::Ping]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_upgrade_that_never_finishes_leaves_the_session_on_polling() {
        let engine = engine();
        let session = polling_session(&engine);
        for words in [&b""[..], b"2probe"] {
            let (mut client, running) = connect(&engine, Some(session.id), 4096);
            if !words.is_empty() {
                send(&mut client, TEXT, words).await;
            }
            let ended = timeout(LONG, running).await.expect("still open").unwrap();
            assert!(matches!(ended, Err(Error::Upgrade)));
            assert!(session.is_http() && !session.is_upgrading());
            assert!(engine.get_socket(session.id).is_some());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn one_websocket_at_a_time_takes_over_a_session() {
        let engine = engine();
        let session = polling_session(&engine);
        let (mut first, _running) = connect(&engine, Some(session.id), 4096);
        tokio::time::sleep(Duration::from_secs(1)).await;
        let (_second, refused) = connect(&engine, Some(session.id), 4096);
        let refused = timeout(Duration::from_secs(1), refused).await.expect("still open").unwrap();
        assert!(matches!(refused, Err(Error::Upgrade)));
        send(&mut first, TEXT, b"2probe").await;
        send(&mut first, TEXT, b"5").await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(session.is_ws() && !session.is_upgrading());
    }

    #[tokio::test(start_paused = true)]
    async fn binary_packets_that_never_make_a_whole_message_end_the_connection() {
        let engine = engine();
        let (mut client, running) = connect(&engine, None, 1024 * 1024);
        // Whole messages of 600 pieces each: as many as somebody likes.
        for _ in 0..3 {
            send(&mut client, TEXT, b"45600-[\"event\"]").await;
            for _ in 0..600 {
                send(&mut client, BINARY, b"x").await;
            }
        }
        // Then one that announces a million, with other messages in between.
        send(&mut client, TEXT, b"451000000-[\"event\"]").await;
        let mut words = Vec::new();
        for (kind, payload) in [
            (TEXT, &b"42[\"another\"]"[..]),
            // It announces nothing, so the one from before still waits.
            (TEXT, b"450-/nope,[\"x\"]"),
            (BINARY, b"x"),
        ] {
            words.extend(head(kind, payload.len()));
            words.extend(payload);
        }
        let mut open = true;
        for _ in 0..5_000 {
            open = client.write_all(&words).await.is_ok();
            if !open {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(!open, "still open");
        running.await.unwrap().unwrap();
        assert_eq!(engine.handler.pieces.load(Ordering::Relaxed), 3 * 600 + 1_000);
        assert_eq!(engine.handler.over.load(Ordering::Relaxed), 1);
    }
}
