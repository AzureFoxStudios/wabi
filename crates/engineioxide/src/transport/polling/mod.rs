//! The polling transport module handles polling, post and init requests
use std::sync::Arc;

use bytes::{Buf, Bytes};
use futures_util::StreamExt;
use http::{Request, Response, StatusCode};
use http_body::Body;
use http_body_util::{BodyExt, Full};

use engineioxide_core::Sid;

use crate::{
    body::ResponseBody,
    engine::EngineIo,
    errors::Error,
    handler::EngineIoHandler,
    packet::{OpenPacket, Packet},
    service::{ProtocolVersion, TransportType},
    transport::polling::payload::Payload,
    visitor::Queue,
    DisconnectReason,
};

mod payload;

/// Create a response for http request
fn http_response<B, D>(
    code: StatusCode,
    data: D,
    is_binary: bool,
) -> Result<Response<ResponseBody<B>>, http::Error>
where
    D: Into<Bytes>,
{
    use http::header::*;
    let body: Bytes = data.into();
    let res = Response::builder()
        .status(code)
        .header(CONTENT_LENGTH, body.len());
    if is_binary {
        res.header(CONTENT_TYPE, "application/octet-stream")
    } else {
        res.header(CONTENT_TYPE, "text/plain; charset=UTF-8")
    }
    .body(ResponseBody::custom_response(Full::new(body)))
}

pub fn open_req<H, B, R>(
    engine: Arc<EngineIo<H>>,
    protocol: ProtocolVersion,
    req: Request<R>,
    #[cfg(feature = "v3")] supports_binary: bool,
) -> Result<Response<ResponseBody<B>>, Error>
where
    H: EngineIoHandler,
    B: Send + 'static,
{
    let socket = engine.create_session(
        protocol,
        TransportType::Polling,
        req.into_parts().0,
        #[cfg(feature = "v3")]
        supports_binary,
    );

    let packet = OpenPacket::new(TransportType::Polling, socket.id, &engine.config);

    socket.spawn_heartbeat(engine.config.ping_interval, engine.config.ping_timeout);

    let packet: String = Packet::Open(packet).into();
    let packet = {
        #[cfg(feature = "v3")]
        {
            let mut packet = packet;
            // The V3 protocol requires the packet length to be prepended to the packet.
            // It doesn't use a packet separator like the V4 protocol (and up).
            if protocol == ProtocolVersion::V3 {
                packet = format!("{}:{}", packet.chars().count(), packet);
            }
            packet
        }
        #[cfg(not(feature = "v3"))]
        packet
    };
    http_response(StatusCode::OK, packet, false).map_err(Error::Http)
}

/// Handle http polling request
///
/// If there is packet in the socket buffer, it will be sent immediately
/// Otherwise it will wait for the next packet to be sent from the socket
pub async fn polling_req<B, H>(
    engine: Arc<EngineIo<H>>,
    protocol: ProtocolVersion,
    sid: Sid,
) -> Result<Response<ResponseBody<B>>, Error>
where
    B: Send + 'static,
    H: EngineIoHandler,
{
    let socket = engine.get_socket(sid).ok_or(Error::UnknownSessionID(sid))?;
    if !socket.is_http() {
        return Err(Error::TransportMismatch);
    }

    // If the socket is already locked, it means that the socket is being used by another request
    // In case of multiple http polling, session should be closed
    let rx = match socket.internal_rx.try_lock() {
        Ok(s) => s,
        Err(_) => {
            socket.close(DisconnectReason::MultipleHttpPollingError);
            return Err(Error::HttpErrorResponse(StatusCode::BAD_REQUEST));
        }
    };

    #[cfg(feature = "tracing")]
    tracing::debug!("[sid={sid}] polling request");

    let max_payload = engine.config.max_payload;

    #[cfg(feature = "v3")]
    let Payload { data, has_binary } =
        payload::encoder(rx, protocol, socket.supports_binary, max_payload).await?;
    #[cfg(not(feature = "v3"))]
    let Payload { data, has_binary } = payload::encoder(rx, protocol, max_payload).await?;

    #[cfg(feature = "tracing")]
    tracing::debug!("[sid={sid}] sending data: {:?}", data);
    // It waits until it is sent, and the next request may come before that.
    Ok(http_response(StatusCode::OK, socket.queue.body(data), has_binary)?)
}

/// What a request brought counts until all of it was read.
struct Arriving(Arc<Queue>);

impl Drop for Arriving {
    fn drop(&mut self) {
        self.0.remove(usize::MAX);
    }
}

/// Handle http polling post request
///
/// Split the body into packets and send them to the internal socket
pub async fn post_req<R, B, H>(
    engine: Arc<EngineIo<H>>,
    protocol: ProtocolVersion,
    sid: Sid,
    body: Request<R>,
) -> Result<Response<ResponseBody<B>>, Error>
where
    H: EngineIoHandler,
    R: Body + Send + Unpin + 'static,
    <R as Body>::Error: std::fmt::Debug,
    <R as Body>::Data: Send,
    B: Send + 'static,
{
    let socket = engine.get_socket(sid).ok_or(Error::UnknownSessionID(sid))?;
    if !socket.is_http() {
        return Err(Error::TransportMismatch);
    }

    // One at a time: a client waits for the answer before it sends again. Another one waits here
    // with nothing of it read.
    let _only = tokio::select! {
        only = socket.sending.lock() => only,
        _ = socket.over.cancelled() => return Err(Error::UnknownSessionID(sid)),
    };
    let arriving = Arriving(socket.arriving.clone());
    let body = body.map(|body| {
        body.map_frame(|frame| {
            if let Some(data) = frame.data_ref() {
                arriving.0.add(data.remaining());
            }
            frame
        })
    });
    let packets = payload::decoder(body, protocol, engine.config.max_payload);
    futures_util::pin_mut!(packets);

    loop {
        let packet = tokio::select! {
            biased;
            _ = socket.arriving.over.cancelled() => {
                socket.close(DisconnectReason::TransportError);
                return Err(Error::PayloadTooLarge);
            }
            packet = packets.next() => packet,
            // Nobody hears the rest.
            _ = socket.over.cancelled() => return Err(Error::UnknownSessionID(sid)),
        };
        let Some(packet) = packet else { break };
        match packet {
            Ok(Packet::Close) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("[sid={sid}] closing session");
                socket.send(Packet::Noop)?;
                engine.close_session(sid, DisconnectReason::TransportClose);
                break;
            }
            Ok(Packet::Pong | Packet::Ping) => socket
                .heartbeat_tx
                .try_send(())
                .map_err(|_| Error::HeartbeatTimeout),
            Ok(Packet::Message(msg)) => {
                socket.text_came(&msg);
                engine.handler.on_message(msg, socket.clone());
                Ok(())
            }
            Ok(Packet::Binary(bin) | Packet::BinaryV3(bin)) => {
                if let Err(e) = socket.admit_binary(bin.len()) {
                    socket.close(DisconnectReason::PacketParsingError);
                    return Err(e);
                }
                engine.handler.on_binary(bin, socket.clone());
                Ok(())
            }
            Ok(p) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("[sid={sid}] bad packet received: {:?}", &p);
                Err(Error::BadPacket(p))
            }
            Err(e) => {
                #[cfg(feature = "tracing")]
                tracing::debug!("[sid={sid}] error parsing packet: {:?}", e);
                // This also answers the client's other request, which would wait for good.
                socket.close(DisconnectReason::PacketParsingError);
                return Err(e);
            }
        }?;
    }
    Ok(http_response(StatusCode::OK, "ok", false)?)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use engineioxide_core::Str;
    use futures_util::stream::unfold;
    use http_body::Frame;
    use http_body_util::StreamBody;
    use tokio::{sync::mpsc, time::sleep};

    use super::*;
    use crate::{
        config::EngineIoConfig,
        socket::Socket,
        visitor::{Account, Visitor},
    };

    #[derive(Debug)]
    struct Handler;
    impl EngineIoHandler for Handler {
        type Data = ();
        fn on_connect(self: Arc<Self>, _: Arc<Socket<()>>) {}
        fn on_disconnect(&self, _: Arc<Socket<()>>, _: DisconnectReason) {}
        fn on_message(self: &Arc<Self>, _: Str, _: Arc<Socket<()>>) {}
        fn on_binary(self: &Arc<Self>, _: Bytes, _: Arc<Socket<()>>) {}
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_that_ends_the_session_answers_the_one_that_waits() {
        let config = EngineIoConfig {
            max_payload: 10,
            ..Default::default()
        };
        let engine = Arc::new(EngineIo::new(Arc::new(Handler), config));
        let version = ProtocolVersion::V4;
        let session = engine.create_session(
            version,
            TransportType::Polling,
            Request::new(()).into_parts().0,
            #[cfg(feature = "v3")]
            false,
        );
        let waiting = tokio::spawn(polling_req::<Full<Bytes>, _>(engine.clone(), version, session.id));
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(session.internal_rx.try_lock().is_err(), "it waits");

        let too_much = Request::new(Full::<Bytes>::from("4".repeat(11)));
        let refused = post_req::<_, Full<Bytes>, _>(engine.clone(), version, session.id, too_much);
        assert!(refused.await.is_err());
        let answer = tokio::time::timeout(Duration::from_secs(1), waiting).await;
        let answer = answer.expect("waits for good").unwrap().unwrap().into_body();
        assert_eq!(answer.collect().await.unwrap().to_bytes(), "1", "the goodbye");
        assert!(engine.get_socket(session.id).is_none() && session.is_closed());
    }

    #[tokio::test(start_paused = true)]
    async fn one_request_at_a_time_sends_and_counts_until_it_is_read() {
        let engine = Arc::new(EngineIo::new(Arc::new(Handler), EngineIoConfig::default()));
        let version = ProtocolVersion::V4;
        let account = Arc::new(Account::new(100, 1, |_| ()));
        let connect = || {
            let visitor = Visitor::default();
            assert!(visitor.sign_in(&account, 9));
            let mut opened = Request::new(()).into_parts().0;
            opened.extensions.insert(visitor);
            engine.create_session(
                version,
                TransportType::Polling,
                opened,
                #[cfg(feature = "v3")]
                false,
            )
        };
        // Its bytes come when they are sent here, and it ends when the sender goes.
        let post = |sid| {
            let (bytes, come) = mpsc::unbounded_channel::<Bytes>();
            let come = unfold(come, |mut come| async move {
                let bytes = come.recv().await?;
                Some((Ok::<_, std::convert::Infallible>(Frame::data(bytes)), come))
            });
            let request = Request::new(StreamBody::new(Box::pin(come)));
            let answer = post_req::<_, Full<Bytes>, _>(engine.clone(), version, sid, request);
            (bytes, tokio::spawn(answer))
        };
        let text = |bytes| Bytes::from("4".repeat(bytes));
        let second = Duration::from_secs(1);

        let session = connect();
        let (one, first) = post(session.id);
        let (other, next) = post(session.id);
        one.send(text(40)).unwrap();
        other.send(text(50)).unwrap();
        sleep(second).await;
        assert_eq!(account.waiting(), 40, "the next one waits");
        drop(one);
        assert!(first.await.unwrap().is_ok());
        sleep(second).await;
        assert_eq!(account.waiting(), 50);
        other.send(text(51)).unwrap();
        assert!(next.await.unwrap().is_err(), "101 are too many");
        assert!(engine.get_socket(session.id).is_none());
        assert_eq!(account.waiting(), 0);

        // When the session ends, so do they, whatever still comes.
        let session = connect();
        let (_one, first) = post(session.id);
        let (_other, next) = post(session.id);
        sleep(second).await;
        engine.close_session(session.id, DisconnectReason::TransportClose);
        for request in [first, next] {
            let answer = tokio::time::timeout(second, request).await;
            assert!(answer.expect("waits for good").unwrap().is_err());
        }
    }
}
