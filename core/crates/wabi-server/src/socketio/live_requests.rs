// The requests of the live connection, before the library sees them: which connection one
// belongs to, and how much it may carry.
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

/// The library names a connection with 16 characters. An app gets them with 32 more that
/// only this server can work out, and only the two together lead to the connection.
pub(crate) const LIVE_NAME_CHARS: usize = 16 + 32;

fn live_name(state: &AppState, sid: &str) -> String {
    use hmac::{Hmac, KeyInit, Mac};
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(state.config.jwt_secret.as_bytes()).expect("HMAC takes any key size");
    mac.update(b"wabi-live-connection\0");
    mac.update(sid.as_bytes());
    format!("{sid}{}", hex::encode(&mac.finalize().into_bytes()[..16]))
}

/// What the library calls the connection of this name.
fn named_connection<'a>(state: &AppState, name: &'a str) -> Option<&'a str> {
    let sid = name.get(..16)?;
    crate::secret_compare::same_secret(&live_name(state, sid), name).then_some(sid)
}

/// The library's hello, with the name for the app and with the smaller limit
/// (see `STRANGER_REQUEST_BYTES`).
async fn hello_for_the_app(state: &AppState, answer: axum::response::Response) -> axum::response::Response {
    use axum::{body::{to_bytes, Body}, http::{header, StatusCode}, response::IntoResponse};
    // A connection that begins as a WebSocket is reached through nothing else.
    if answer.status() != StatusCode::OK {
        return answer;
    }
    let (mut parts, body) = answer.into_parts();
    let hello = to_bytes(body, 64 * 1024).await.ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes.strip_prefix(b"0")?).ok())
        .and_then(|mut hello| {
            hello["sid"] = json!(live_name(state, hello["sid"].as_str()?));
            hello["maxPayload"] = json!(STRANGER_REQUEST_BYTES);
            Some(hello)
        });
    let Some(hello) = hello else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    parts.headers.remove(header::CONTENT_LENGTH);
    axum::response::Response::from_parts(parts, Body::from(format!("0{hello}")))
}

/// Goes around the Socket.IO layer: which connection a request belongs to, and how much
/// it may carry. A member may send a whole board at once, others little. What is too large
/// even for a member is not done, the member is told, and the connection stays.
pub async fn live_requests(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::{body::Body, http::{header, Method, StatusCode, Uri}, response::IntoResponse};

    if !request.uri().path().starts_with("/socket.io") {
        return next.run(request).await;
    }
    let query = request.uri().query().unwrap_or_default();
    let Some(name) = query.split('&').find_map(|part| part.strip_prefix("sid=")) else {
        let opens = request.method() == Method::GET;
        request.extensions_mut().insert(engineioxide::visitor::Visitor::default());
        let request = request.map(|body| Body::new(http_body_util::Limited::new(body, STRANGER_REQUEST_BYTES as usize)));
        let answer = next.run(request).await;
        return if opens { hello_for_the_app(&state, answer).await } else { answer };
    };
    let Some(sid) = named_connection(&state, name) else {
        // As the library says it, for example after a restart: the app opens a new one.
        return (StatusCode::BAD_REQUEST, [(header::CONTENT_TYPE, "application/json")], r#"{"code":"1","message":"Session ID unknown"}"#).into_response();
    };
    let socket = state.socket_io().and_then(|io| io.get_socket(sid.parse().ok()?));
    let rest: String = query.split('&').filter(|part| !part.starts_with("sid=")).map(|part| format!("{part}&")).collect();
    let Ok(uri) = Uri::try_from(format!("{}?{rest}sid={sid}", request.uri().path())) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    *request.uri_mut() = uri;
    if request.method() != Method::POST {
        return next.run(request).await;
    }

    // Only connections whose sign-in was accepted are found above.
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
