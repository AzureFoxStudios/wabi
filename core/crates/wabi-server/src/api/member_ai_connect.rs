//! A keeper signs their own AI in: the address for an AI app, and the rules that
//! the Allow page, the code, each renewal and each call ask (`standing`). The rest
//! of the sign-in is that of every AI connection (`super::ai_connect`).
//!
//! - POST /api/bot/member-ai/connect {botUserId, app, origin}
//! - GET  /api/bot/member-ai/connections?botUserId=
//! - POST /api/bot/member-ai/disconnect {botUserId, connectionId}
//!
//! No key is made, changed or shown here, and nothing switches an AI on. The
//! address opens nothing: Allow does, and asks for the keeper's password. To
//! everybody but the keeper, the owner included, the page answers as for an address
//! that does not exist. (An AI app that has the address finds the sign-in there.)

use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::{header, HeaderMap},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    ai_connect::{checked_origin, internal, view},
    bots::stepup_header,
    member_ai::{not_yours, require_member, unreadable},
};
use crate::{
    ai_connections::{now, AiApp, AiConnections, Connection, Reach, Session},
    auth_extractor::{decode_token, refuse_stopped_bot, stepup_made_at, AuthUser, CurrentAuthorizationGuard},
    bot_policy::AuditEvent,
    bot_sponsor::is_member_in_good_standing,
    error::{AppError, Result},
    member_ai_use::TOO_MANY,
    state::AppState,
};

/// How a person stands to the AI a connection is for, at this moment.
pub(super) enum Standing {
    /// They keep it and it may work.
    Works,
    /// They keep it and it is paused; the reason in words.
    Stopped(String),
    /// Not theirs, retired, or it cannot be told: also when its entry is missing,
    /// which elsewhere means that an AI is the owner's.
    NotTheirs,
}

/// Reads memory. Call `member_ais.refresh()` once per request, before any lock.
pub(super) async fn standing(state: &AppState, bot: u64, person: i64) -> Result<Standing> {
    let theirs = matches!(state.member_ais.of(bot), Ok(Some(ai)) if ai.keeper as i64 == person && !ai.retired);
    if !theirs || !is_member_in_good_standing(state, person as u64).await? {
        return Ok(Standing::NotTheirs);
    }
    match refuse_stopped_bot(state, bot).await {
        Ok(()) => Ok(Standing::Works),
        Err(AppError::Forbidden(why)) => Ok(Standing::Stopped(why)),
        Err(AppError::Unauthorized(_) | AppError::ServiceUnavailable(_)) => Ok(Standing::NotTheirs),
        Err(error) => Err(error),
    }
}

/// Allow for one's own AI needs the password from the last two minutes. The proof
/// is checked under the credential that Allow holds, so a sign-out ends both.
pub(super) async fn confirm(state: &AppState, credential: &CurrentAuthorizationGuard, keeper: i64, headers: &HeaderMap) -> Result<()> {
    let again = || AppError::Unauthorized("Confirm your password again to connect your AI".into());
    let claims = decode_token(&stepup_header(headers).map_err(|_| again())?, &state.config.jwt_secret).await.map_err(|_| again())?;
    credential.validate_stepup(&claims, keeper).map_err(|_| again())?;
    if chrono::Utc::now().timestamp() - stepup_made_at(claims.iat, claims.exp) > 120 {
        return Err(again());
    }
    if !state.member_ai_use.may_sign_in(keeper) {
        return Err(AppError::TooManyRequests(TOO_MANY.into()));
    }
    Ok(())
}

/// The address in such a connection was given by its keeper. Under any other name
/// of this server it is not served: a keeper could have written another website
/// there, and somebody's AI app would be sent to it from here. A name that only
/// a proxy uses for this machine says nothing about that; that there is a proxy
/// shows in the headers it adds, which an AI app does not send. Only names are
/// compared: a proxy may leave the port out.
pub(super) fn asked_elsewhere(connection: &Connection, headers: &HeaderMap) -> bool {
    if connection.reach != Reach::OwnAi {
        return false;
    }
    let host = |url: String| reqwest::Url::parse(&url).ok()?.host_str().map(|host| host.trim_matches(['[', ']']).to_ascii_lowercase());
    let Some(own) = host(connection.origin.clone()) else { return true };
    let given = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).and_then(|value| host(format!("http://{}", value.split(',').next()?.trim())));
    if given("x-forwarded-host").as_ref() == Some(&own) {
        return false;
    }
    let Some(asked) = given(header::HOST.as_str()) else { return false };
    let is_local = |host: &str| match host.parse::<std::net::IpAddr>() {
        // 100.64.0.0/10 as well: private access gives such addresses.
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Err(_) => !host.contains('.'),
    };
    let behind_a_proxy = ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip", "forwarded", "cf-connecting-ip"]
        .iter().any(|name| headers.contains_key(*name));
    asked != own && !(is_local(&asked) && (is_local(&own) || behind_a_proxy))
}

/// The connections for this AI, with who is signed in.
async fn of(state: &AppState, bot: u64) -> Vec<(Connection, Vec<Session>)> {
    let mut all = state.ai_connections.reaching(&Reach::OwnAi).await;
    all.retain(|(connection, _)| connection.bot_user_id == bot);
    all
}

/// Whether there is an address for this AI that its keeper made. It says that an AI
/// is a member's also when `bot_requests.json` was lost.
pub(super) async fn was_signed_in_by_a_keeper(state: &AppState, bot: u64) -> bool {
    !of(state, bot).await.is_empty()
}

/// The AI was retired: its addresses go too.
pub(super) async fn forget(state: &AppState, bot: u64) {
    for (connection, _) in of(state, bot).await {
        if let Err(error) = state.ai_connections.remove(&connection.id).await {
            // It opens nothing any more: the AI has no key.
            tracing::error!(%error, bot, "a connection of a retired AI could not be removed");
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Connect {
    pub(super) bot_user_id: u64,
    pub(super) app: AiApp,
    /// The address in the keeper's address bar.
    pub(super) origin: String,
}

pub(super) async fn connect(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<Connect>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let (actor, bot) = (auth.user_id, input.bot_user_id);
    let given = checked_origin(&input.origin);
    let (connection, new) = state.keeper_bot_operation(auth, None, move |state| async move {
        // One at a time, and not while the owner retires it.
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        state.member_ais.of(bot).map_err(|_| unreadable())?;
        match standing(&state, bot, actor).await? {
            Standing::Works => {}
            Standing::Stopped(why) => return Err(AppError::Conflict(why)),
            Standing::NotTheirs => return Err(not_yours()),
        }
        let origin = given?;
        let key = state.bot_registry.fingerprint(bot).await
            .ok_or_else(|| AppError::Conflict("The server owner switched this AI off".into()))?;
        let same_app: Vec<_> = of(&state, bot).await.into_iter().map(|(connection, _)| connection).filter(|old| old.app == input.app).collect();
        if let Some(old) = same_app.iter().find(|old| old.origin == origin && old.bot_key == key) {
            return Ok((old.clone(), false));
        }
        if !state.member_ai_use.may_sign_in(actor) {
            return Err(AppError::TooManyRequests(TOO_MANY.into()));
        }
        // The server has another address now. The AI account stays as it is.
        for old in same_app {
            state.ai_connections.remove(&old.id).await.map_err(internal)?;
        }
        let connection = Connection {
            id: AiConnections::new_id(),
            app: input.app,
            reach: Reach::OwnAi,
            bot_user_id: bot,
            bot_key: key,
            origin,
            created_by: actor,
            created_at: now(),
        };
        state.ai_connections.insert(connection.clone()).await.map_err(internal)?;
        Ok((connection, true))
    }).await?;
    if new {
        state.bot_policy.record(AuditEvent::new(bot, "ai_connected").actor(actor)).await;
    }
    Ok(Json(view(&connection)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Which {
    bot_user_id: u64,
}

/// That this person keeps the AI, also while it is paused.
async fn require_keeper(state: &AppState, bot: u64, person: i64) -> Result<()> {
    match state.member_ais.of(bot).map_err(|_| unreadable())? {
        Some(ai) if ai.keeper as i64 == person => Ok(()),
        _ => Err(not_yours()),
    }
}

pub(super) async fn connections(State(state): State<Arc<AppState>>, auth: AuthUser, Query(which): Query<Which>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    state.member_ais.refresh();
    require_keeper(&state, which.bot_user_id, auth.user_id).await?;
    let rows: Vec<Value> = of(&state, which.bot_user_id).await.iter().map(|(connection, sessions)| {
        let mut row = view(connection);
        row["signedIn"] = sessions.iter().map(|session| json!({ "app": session.client, "since": session.approved_at })).collect();
        row
    }).collect();
    Ok(Json(json!({ "connections": rows })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Disconnect {
    bot_user_id: u64,
    connection_id: String,
}

/// Only takes away, so it asks for no password and works while the AI is paused.
pub(super) async fn disconnect(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<Disconnect>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let (actor, bot) = (auth.user_id, input.bot_user_id);
    state.keeper_bot_operation(auth, None, move |state| async move {
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        require_keeper(&state, bot, actor).await?;
        if !of(&state, bot).await.iter().any(|(connection, _)| connection.id == input.connection_id) {
            return Err(AppError::NotFound("No such connection of this AI".into()));
        }
        state.ai_connections.remove(&input.connection_id).await.map_err(internal)
    }).await?;
    state.bot_policy.record(AuditEvent::new(bot, "ai_disconnected").actor(actor)).await;
    Ok(Json(json!({ "removed": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_strange_address_in_a_keepers_connection_is_not_passed_on() {
        let connection = |reach, origin: &str| Connection {
            id: "a".into(), app: AiApp::Codex, reach, bot_user_id: 1, bot_key: String::new(), origin: origin.into(), created_by: 1, created_at: 1,
        };
        let headers = |pairs: &[(&'static str, &str)]| pairs.iter().map(|(name, value)| (header::HeaderName::from_static(name), value.parse().unwrap())).collect::<HeaderMap>();
        let own = connection(Reach::OwnAi, "https://wabi.example");
        for fine in [
            &[("host", "wabi.example")][..], &[("host", "WABI.example:443")], &[("host", "localhost:3001"), ("x-forwarded-for", "8.8.8.8")],
            &[("host", "wabi:3001"), ("x-real-ip", "8.8.8.8")], &[("host", "100.80.1.2:3001"), ("x-forwarded-proto", "https")], &[], &[("host", "inner.example"), ("x-forwarded-host", "wabi.example, inner.example")],
        ] {
            assert!(!asked_elsewhere(&own, &headers(fine)), "{fine:?}");
        }
        for other in [&[("host", "real.example")][..], &[("host", "8.8.8.8")], &[("host", "localhost:3001")], &[("host", "10.0.0.5:3001")], &[("host", "wabi:3001")], &[("host", "wabi.example.evil.example")], &[("host", "real.example"), ("x-forwarded-host", "real.example")]] {
            assert!(asked_elsewhere(&own, &headers(other)), "{other:?}");
        }
        let home = connection(Reach::OwnAi, "http://192.168.1.4:3001");
        assert!(!asked_elsewhere(&home, &headers(&[("host", "localhost:3001")])));
        assert!(!asked_elsewhere(&connection(Reach::WholeServer, "https://wabi.example"), &headers(&[("host", "real.example")])));
    }
}
