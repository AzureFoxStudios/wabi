//! Break-glass operator endpoints.
//!
//! These are reachable ONLY from the loopback interface AND only when a
//! `WABI_OPERATOR_SECRET` is configured. They exist for the "person with
//! console access to the machine" scenario: when the owner is compromised or
//! locked out and recovery codes are unavailable, an operator can reset
//! ownership or revoke all tokens without needing a valid JWT.
//!
//! Because they bypass normal auth, BOTH guards (loopback + operator secret)
//! must pass or the request is rejected.
//!
//! The door has no rate limit (every caller is 127.0.0.1, so a limit could not
//! tell the operator from a guesser). What protects it is a secret of at least
//! 24 random characters. The server checks only length and known example
//! values, not randomness: a weak secret still opens the door, but the server
//! warns at start and in the status reply (`operator_secret_warning`), never
//! printing the value.

use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{rejection::JsonRejection, ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::downtime::{take_back, tell_everyone};
use crate::{
    downtime::{Plan, WRONG_PLAN},
    state::AppState,
};
use std::sync::Arc;
use wabidb::engine::wabi_store::WabiStore;

/// Local JSON error helper (operator endpoints are self-contained).
fn json_error(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

#[derive(Debug, Deserialize)]
struct ResetOwnerInput {
    #[serde(rename = "userId")]
    user_id: i64,
}

#[derive(Debug, Serialize)]
struct OperatorStatus {
    enabled: bool,
    owner_user_id: Option<i64>,
    loopback_only: bool,
    /// Present only when the configured secret is weak (owner's question
    /// T2, warn default). Never carries the secret itself.
    #[serde(rename = "secretWarning", skip_serializing_if = "Option::is_none")]
    secret_warning: Option<String>,
    /// `stopped` until a restart, or `disk full` until there is room: nothing is
    /// saved.
    #[serde(skip_serializing_if = "Option::is_none")]
    database: Option<&'static str>,
    /// Why, in the words of the database. It can name files; only here.
    #[serde(skip_serializing_if = "Option::is_none")]
    database_problem: Option<String>,
}

/// Example values the docs show for `WABI_OPERATOR_SECRET`. Compared ignoring
/// ASCII case.
const DOCUMENTED_EXAMPLE_SECRETS: [&str; 2] = ["<your-local-operator-secret>", "<secret>"];

/// Shortest operator secret that carries no warning, in characters.
const MIN_OPERATOR_SECRET_CHARS: usize = 24;

/// Why a configured operator secret is weak, or `None` when it is not. An
/// empty value is not judged here: it means no door at all. The reason never
/// contains the value.
pub(crate) fn operator_secret_weakness(secret: &str) -> Option<&'static str> {
    if secret_cannot_be_sent(secret) {
        return Some(UNSENDABLE_SECRET_REASON);
    }
    if DOCUMENTED_EXAMPLE_SECRETS
        .iter()
        .any(|example| secret.eq_ignore_ascii_case(example))
    {
        return Some("it is an example value from the documentation");
    }
    if secret.starts_with('<') && secret.ends_with('>') {
        return Some("it looks like a placeholder in angle brackets");
    }
    if secret
        .get(..10)
        .is_some_and(|start| start.eq_ignore_ascii_case("REPLACE_ME"))
    {
        return Some("it starts with REPLACE_ME, a placeholder");
    }
    if secret.chars().count() < MIN_OPERATOR_SECRET_CHARS {
        return Some("it is shorter than 24 characters");
    }
    None
}

/// Reason given when the secret cannot travel in the header.
const UNSENDABLE_SECRET_REASON: &str =
    "it contains characters that cannot be sent in the x-operator-secret header, so the door can never be opened";

/// True when no client can send this secret in the `x-operator-secret`
/// header: `HeaderValue::to_str` (used by `operator_secret_ok`) rejects any
/// byte outside visible ASCII, and the HTTP parser trims spaces and tabs at
/// either end of a header value. The comparison itself is not loosened.
fn secret_cannot_be_sent(secret: &str) -> bool {
    secret.bytes().any(|b| !(0x20..=0x7e).contains(&b))
        || secret.starts_with([' ', '\t'])
        || secret.ends_with([' ', '\t'])
}

/// The warning for a weak operator secret, said once in the log at start and
/// in every door status reply. Never contains the value.
pub(crate) fn operator_secret_warning(secret: &str) -> Option<String> {
    if secret_cannot_be_sent(secret) {
        return Some(format!(
            "WABI_OPERATOR_SECRET is unusable ({UNSENDABLE_SECRET_REASON}). Every emergency command will be \
             refused with 403. Replace it with visible ASCII characters only and no space at either end, for \
             example the output of `openssl rand -hex 32`. Bare metal: edit .env and restart the server. Docker: \
             edit .env, then run `docker compose up -d` (a plain restart does not re-read .env)."
        ));
    }
    operator_secret_weakness(secret).map(|reason| {
        format!(
            "WABI_OPERATOR_SECRET is weak ({reason}). Any program on this machine could guess it and use the \
             emergency commands. Replace it with at least 24 random characters, for example the output of \
             `openssl rand -hex 32`. Bare metal: edit .env and restart the server. Docker: edit .env, then run \
             `docker compose up -d` (a plain restart does not re-read .env)."
        )
    })
}

/// True only when the request originated from the loopback interface.
fn is_loopback(connect_info: ConnectInfo<SocketAddr>) -> bool {
    connect_info.0.ip().is_loopback()
}

/// True only when a operator secret is configured AND matches the request.
fn operator_secret_ok(headers: &HeaderMap) -> bool {
    let Ok(expected) = std::env::var("WABI_OPERATOR_SECRET") else {
        return false;
    };
    if expected.is_empty() {
        return false;
    }
    let Some(provided) = headers
        .get("x-operator-secret")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    crate::secret_compare::same_secret(&expected, provided)
}

/// Headers a reverse proxy, tunnel, Anchor or the in-process Tailcat pipe
/// forwarder adds. A loopback socket peer that carries one is relaying someone
/// else's request, not a console operator.
const FORWARDING_HEADERS: [&str; 7] = [
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "cf-connecting-ip",
    wabi_tailcat::forwarder::PIPE_AUTH_HEADER,
    wabi_tailcat::forwarder::PIPE_CLIENT_HEADER,
];

fn is_forwarded(headers: &HeaderMap) -> bool {
    FORWARDING_HEADERS
        .iter()
        .any(|name| headers.contains_key(*name))
}

/// Guard used by every operator endpoint.
pub(crate) fn operator_auth(
    headers: &HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
) -> Result<(), Response> {
    if !is_loopback(connect_info) || is_forwarded(headers) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Operator commands must come straight from a program on this machine, not through a proxy, tunnel or forwarder.",
        ));
    }
    if !operator_secret_ok(headers) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Wrong or missing operator secret. Send the value of WABI_OPERATOR_SECRET from this server's settings in the x-operator-secret header.",
        ));
    }
    Ok(())
}

async fn operator_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(resp) = operator_auth(&headers, connect_info) {
        return resp;
    }
    let owner = *state.owner_user_id.read().await;
    // operator_auth admitted the request, so the secret is set and not empty.
    let secret_warning = std::env::var("WABI_OPERATOR_SECRET")
        .ok()
        .and_then(|secret| operator_secret_warning(&secret));
    Json(json!(OperatorStatus {
        enabled: true,
        owner_user_id: owner,
        loopback_only: true,
        secret_warning,
        database: match state.wdb.engine() {
            engine if !engine.is_healthy() => Some("stopped"),
            engine if engine.disk_is_full() => Some("disk full"),
            _ => None,
        },
        database_problem: match state.wdb.engine().halt_reason() {
            Some(reason) => Some(reason),
            // What /readyz asks, whose answer to everybody leaves the reason out.
            None => state.wdb.list_users().await.err().map(|error| error.to_string()),
        },
    }))
    .into_response()
}

/// Reset the server owner. Revokes the previous owner's tokens and assigns
/// ownership to `userId`. Intended for true lockout recovery.
async fn reset_owner(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
    body: Result<Json<ResetOwnerInput>, JsonRejection>,
) -> Response {
    // Who is asking is checked before the body is read, so a caller without
    // the secret learns nothing about what the command expects.
    if let Err(resp) = operator_auth(&headers, connect_info) {
        return resp;
    }
    let Ok(Json(input)) = body else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "reset-owner needs a JSON body such as {\"userId\": 2}",
        );
    };
    // Revoke the old owner's sessions so a compromised owner can't immediately
    // re-assert control.
    let old_owner = *state.owner_user_id.read().await;
    if let Some(old) = old_owner {
        if old != input.user_id {
            if state.revoke_user(old).await.is_err() {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
            }
        }
    }
    // Persist the new owner.
    if state.set_owner_durably(input.user_id, None).await.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save owner");
    }
    if state.revoke_all_tokens().await.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
    }
    Json(json!({ "success": true, "owner_user_id": input.user_id })).into_response()
}

/// Revoke every outstanding token (force global re-auth), or with a time in the body only
/// those made before it, for a server that moved to another address.
async fn revoke_all(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Response {
    if let Err(resp) = operator_auth(&headers, connect_info) {
        return resp;
    }
    let as_json = headers.get(axum::http::header::CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().starts_with(b"application/json"));
    let before = match sign_out_before(&body, as_json, Utc::now()) {
        Ok(before) => before,
        Err(why) => return json_error(StatusCode::BAD_REQUEST, why),
    };
    let ended = match before {
        Some(before) => state.revoke_tokens_before(before.timestamp().max(0) as u64).await,
        None => state.revoke_all_tokens().await,
    };
    if ended.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
    }
    match before {
        Some(before) => Json(json!({ "success": true, "before": before.to_rfc3339_opts(SecondsFormat::Secs, true) })).into_response(),
        None => Json(json!({ "success": true })).into_response(),
    }
}

/// The time `revoke-all` was given, or `None` for everybody: only when nothing at all was sent.
/// A slip of the pen must not sign everybody out, and JSON without a time is one.
fn sign_out_before(body: &[u8], as_json: bool, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>, &'static str> {
    const WRONG: &str = "Nobody was signed out. To sign everybody out, send no body and no content type. For the sign-ins made before a time, send it as JSON, such as {\"before\": \"2027-01-31T18:00:00+07:00\"}.";
    if body.is_empty() && !as_json {
        return Ok(None);
    }
    let fields: serde_json::Map<String, serde_json::Value> = serde_json::from_slice(body).map_err(|_| WRONG)?;
    let time = fields.get("before").filter(|_| fields.len() == 1).and_then(|time| time.as_str()).ok_or(WRONG)?;
    let before = DateTime::parse_from_rfc3339(time).map_err(|_| WRONG)?.to_utc();
    if before > now {
        return Err("Nobody was signed out: that time is still to come.");
    }
    // A sign-in knows its whole second only.
    if before.timestamp_subsec_nanos() != 0 {
        return Err("Nobody was signed out: give the time in whole seconds.");
    }
    Ok(Some(before))
}

/// Tell everybody who is connected that this server goes down for an update soon. For the
/// script that stops it; `scripts/going-down.sh` sends this.
async fn announce_downtime(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
    body: Result<Json<Plan>, JsonRejection>,
) -> Response {
    if let Err(resp) = operator_auth(&headers, connect_info) {
        return resp;
    }
    match body.ok().and_then(|Json(plan)| tell_everyone(&state, plan)) {
        Some(notice) => Json(json!({ "success": true, "downtime": notice })).into_response(),
        None => json_error(StatusCode::BAD_REQUEST, WRONG_PLAN),
    }
}

async fn call_off_downtime(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: ConnectInfo<SocketAddr>,
) -> Response {
    if let Err(resp) = operator_auth(&headers, connect_info) {
        return resp;
    }
    take_back(&state);
    Json(json!({ "success": true, "downtime": null })).into_response()
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/status", get(operator_status))
        .route("/reset-owner", post(reset_owner))
        .route("/revoke-all", post(revoke_all))
        .route("/downtime", post(announce_downtime).delete(call_off_downtime))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::{operator_secret_warning, operator_secret_weakness, sign_out_before};

    #[test]
    fn a_time_that_cannot_be_read_signs_nobody_out() {
        let now = "2027-01-07T12:00:00Z".parse().unwrap();
        assert_eq!(sign_out_before(b"", false, now), Ok(None));
        for (slip, as_json) in [("", true), (" \n", true), (" \n", false), ("{}", true), ("{}", false)] {
            assert!(sign_out_before(slip.as_bytes(), as_json, now).unwrap_err().starts_with("Nobody was signed out."), "{slip:?} {as_json}");
        }
        let time = |text: &str| sign_out_before(text.as_bytes(), true, now).map(|before| before.unwrap().to_rfc3339());
        assert_eq!(time(r#"{"before":"2027-01-01T15:06:00+07:00"}"#).unwrap(), "2027-01-01T08:06:00+00:00");
        for wrong in [r#"{"before":null}"#, r#"{"before":""}"#, r#"{"before":1798790760}"#, r#"{"before":"2027-01-01"}"#, r#"{"before":"2027-01-01T15:06:00"}"#, r#"{"befor":"2027-01-01T15:06:00Z"}"#, r#"{"before":"2027-01-01T15:06:00Z","user":1}"#, "before=2027", "[]", "null"] {
            assert!(time(wrong).unwrap_err().starts_with("Nobody was signed out."), "{wrong}");
        }
        assert!(time(r#"{"before":"2027-01-07T12:00:01Z"}"#).unwrap_err().contains("still to come"));
        assert!(time(r#"{"before":"2027-01-01T15:06:00.900+07:00"}"#).unwrap_err().contains("whole seconds"));
    }

    #[test]
    fn operator_secret_weakness_flags_short_and_example_values() {
        let weak = [
            "secret",
            "abcdefghijklmnopqrstuvw", // 23 characters
            "<your-local-operator-secret>",
            "<YOUR-LOCAL-OPERATOR-SECRET>",
            "<secret>",
            "REPLACE_ME_operator_secret_value_00",
            "replace_me_operator_secret_value_00",
        ];
        for value in weak {
            assert!(operator_secret_weakness(value).is_some(), "{value} is weak");
            let warning = operator_secret_warning(value).unwrap();
            assert!(!warning.contains(value), "the warning never prints the value");
        }
        let strong = [
            "abcdefghijklmnopqrstuvwx", // 24 characters
            "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
            "0b5c3d2e8f1a4b6c9d7e2f3a1b4c5d6e",
            // Copied from the integration tests, which a unit test cannot reach.
            "isolated-operator-door-contract-secret",
            "isolated-checkpoint-contract-operator-secret",
            "disposable-peer-verification-fixture-secret",
        ];
        for value in strong {
            assert_eq!(operator_secret_weakness(value), None, "{value} is not weak");
            assert_eq!(operator_secret_warning(value), None);
        }
        // Length counts characters, not bytes.
        assert!(operator_secret_weakness("ééééééééééééé").is_some());
    }

    /// A secret that no client can send in the `x-operator-secret` header
    /// (a byte outside visible ASCII, or a space at either end, which the
    /// HTTP parser trims) leaves a door nobody can open, so it warns even
    /// when it is long.
    #[test]
    fn operator_secret_weakness_flags_secrets_that_cannot_be_sent() {
        let unsendable = [
            "abcdefghijklmnopqrstuvwxyzabcé", // 30 characters with an accented letter
            "abcdefghijklmnopqrstuvwxyzabc ", // 30 characters, trailing space
            " abcdefghijklmnopqrstuvwxyzabc", // 30 characters, leading space
            "abcdefghijklmno\u{7}pqrstuvwxyzabc", // a control character
            "abcdefghijklmnopqrstuvwxyzabc\t", // trailing tab
            "abcdefghijklmnopqrstuvwxyzabc\u{1F600}", // an emoji
        ];
        for value in unsendable {
            let reason = operator_secret_weakness(value);
            assert!(
                reason.is_some_and(|r| r.contains("cannot be sent")),
                "{value:?} cannot be sent, got {reason:?}"
            );
            let warning = operator_secret_warning(value).unwrap();
            assert!(!warning.contains(value), "the warning never prints the value");
            assert!(warning.contains("can never be opened"), "{warning}");
            assert!(!warning.contains("could guess it"), "{warning}");
        }
        // A space inside the secret can be sent, and a hex secret is fine.
        assert_eq!(operator_secret_weakness("abcdefghijkl mnopqrstuvwxyzabc"), None);
        assert_eq!(
            operator_secret_weakness("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"),
            None
        );
    }
}
