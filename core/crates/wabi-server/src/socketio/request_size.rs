// How much one request of the live connection may carry.
//
// Where no WebSocket gets through (a strict network, some proxies, and the first
// moment of every connection) each event travels in a request of its own. The
// library ends the whole connection when one is larger than it takes, and its own
// limit is 100 kB: a full whiteboard is twenty times that. Then the app connects
// again, sends the same again, and loses what was drawn.

/// The largest board (2 MiB) fits with everything around it.
const MEMBER_REQUEST_BYTES: u64 = 3_000_000;

/// Who has not signed in only has to say who they are. Guests draw no boards.
///
/// Every app is told this one when it connects. It splits what waits accordingly, so
/// only a single event that is larger by itself travels in a larger request. Else a
/// guest's messages of a minute without signal would come as one, and be refused as one.
const STRANGER_REQUEST_BYTES: u64 = 100_000;

/// A member's request that is too large is still read up to here and thrown away:
/// a browser does not hear an answer that comes while it is sending.
const THROWN_AWAY_BYTES: u64 = 16_000_000;

fn socket_named_in(state: &AppState, query: &str) -> Option<SocketRef> {
    let sid = query.split('&').find_map(|part| part.strip_prefix("sid="))?.parse().ok()?;
    // Only connections whose sign-in was accepted are found here.
    state.socket_io()?.get_socket(sid)
}

/// The library's hello names its own limit. See `STRANGER_REQUEST_BYTES`.
async fn tell_the_smaller_limit(answer: axum::response::Response) -> axum::response::Response {
    use axum::{body::{to_bytes, Body}, http::{header, StatusCode}, response::IntoResponse};
    // A WebSocket has nothing to split, and a refusal names no limit.
    if answer.status() != StatusCode::OK {
        return answer;
    }
    let (mut parts, body) = answer.into_parts();
    let Ok(hello) = to_bytes(body, 64 * 1024).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let hello = String::from_utf8_lossy(&hello).replace(
        &format!("\"maxPayload\":{MEMBER_REQUEST_BYTES}"),
        &format!("\"maxPayload\":{STRANGER_REQUEST_BYTES}"),
    );
    parts.headers.remove(header::CONTENT_LENGTH);
    axum::response::Response::from_parts(parts, Body::from(hello))
}

/// Goes around the Socket.IO layer. A member may send a whole board at once, others
/// little. What is too large even for a member is not done, the member is told, and
/// the connection stays.
pub async fn live_request_size(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::{body::Body, http::{header, Method, StatusCode}, response::IntoResponse};

    if !request.uri().path().starts_with("/socket.io") {
        return next.run(request).await;
    }
    if request.method() == Method::GET && !crate::rate_limit::names_a_connection(request.uri().query().unwrap_or_default()) {
        return tell_the_smaller_limit(next.run(request).await).await;
    }
    if request.method() != Method::POST {
        return next.run(request).await;
    }
    let socket = socket_named_in(&state, request.uri().query().unwrap_or_default());
    let member = socket.as_ref().is_some_and(|socket| socket.extensions.get::<GuestViewer>().is_none());
    let most = if member { MEMBER_REQUEST_BYTES } else { STRANGER_REQUEST_BYTES };
    let announced = request.headers().get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<u64>().ok());
    if !announced.is_some_and(|bytes| bytes > most) {
        // One that does not say its size, or says it wrong, is cut off at the same place,
        // and the library ends that connection. Browsers always say it.
        return next.run(request.map(|body| Body::new(http_body_util::Limited::new(body, most as usize)))).await;
    }
    let Some(socket) = socket.filter(|_| announced.is_some_and(|bytes| bytes <= THROWN_AWAY_BYTES)) else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let mut parts = Body::new(http_body_util::Limited::new(request.into_body(), THROWN_AWAY_BYTES as usize)).into_data_stream();
    while let Some(part) = futures::StreamExt::next(&mut parts).await {
        if part.is_err() {
            return StatusCode::BAD_REQUEST.into_response();
        }
    }
    warn!("[sio] {} sent a request of {} bytes, more than {most}: not done", socket.id, announced.unwrap_or_default());
    let _ = socket.emit("request-too-large", &json!({
        "most": most,
        "error": "That was too large to send, so it didn't go out. Try it in smaller pieces.",
    }));
    // What the library answers. Anything else ends the connection in the app.
    ([(header::CONTENT_TYPE, "text/plain; charset=UTF-8")], "ok").into_response()
}
