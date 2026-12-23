//! `ip` lines of the block list (`blacklist.txt`), which only somebody with the
//! server's files can write.
//!
//! An address is not a person. Behind a proxy or tunnel that is not named in
//! `WABI_TRUSTED_PROXIES` every visitor has the proxy's address, because what an
//! unknown proxy says about its visitors is not believed; a block of it shuts
//! everybody out. The owner must not be among them:
//!
//! - From a blocked address the app itself and the ways to sign in still open.
//!   Nobody gets further with them, except the owner.
//! - A signed-in request of the owner is never counted. Their live connection
//!   shows no sign-in at this point, so for a while the address is free: it is
//!   plainly not only the address of the one it was meant for.
//!
//! Both are said in the log, and so is a line for an address that looks like a
//! proxy, when the list is read.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};

use crate::state::AppState;

/// How long an address stays free after the owner's last request from it. The app
/// asks for something every few minutes.
const OWNER_WAS_HERE: Duration = Duration::from_secs(15 * 60);

/// Blocked addresses the owner uses, and until when they are free.
#[derive(Default)]
pub struct OwnerAddresses(Mutex<HashMap<String, Instant>>);

impl OwnerAddresses {
    fn is_free(&self, address: &str) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).get(address).is_some_and(|until| Instant::now() < *until)
    }

    /// False when it was free already.
    fn free(&self, address: &str) -> bool {
        let now = Instant::now();
        let mut addresses = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        addresses.retain(|_, until| now < *until);
        addresses.insert(address.to_owned(), now + OWNER_WAS_HERE).is_none()
    }
}

/// An address of this machine or of a private network: of a proxy or a tunnel, or
/// of somebody in the same house.
pub(crate) fn may_be_a_proxy(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
    }
}

/// The app itself and what it needs to sign somebody in.
fn leads_to_the_sign_in(method: &Method, path: &str) -> bool {
    let read = method == Method::GET || method == Method::HEAD;
    match path.strip_prefix("/api/") {
        Some("auth/login" | "auth/refresh" | "auth/recover") => method == Method::POST,
        Some(path) => read && (path.starts_with("public/") || path == "setup/status"),
        // Everything without a route of its own is the app.
        None => read && !["/uploads/", "/ws", "/socket.io", "/mcp", "/metrics"].iter().any(|closed| path.starts_with(closed)),
    }
}

async fn is_the_owner(state: &Arc<AppState>, headers: &HeaderMap) -> bool {
    let Some(token) = headers.get("authorization").and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer ")) else { return false };
    match crate::auth_extractor::authenticate_access_token(state, token).await {
        Ok(auth) => state.is_owner(auth.user_id).await,
        Err(_) => false,
    }
}

pub(crate) async fn middleware(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let address = crate::rate_limit::trusted_client_ip(request.headers(), peer);
    let Some(blacklist) = state.get_blacklist().await else {
        return (StatusCode::SERVICE_UNAVAILABLE, "Admission policy unavailable").into_response();
    };
    if blacklist.is_ip_banned(&address).await.is_some() {
        if is_the_owner(&state, request.headers()).await {
            if state.owner_addresses.free(&address) {
                tracing::warn!("The owner is signed in from {address}, which is blocked in blacklist.txt, so that line does not count for now. Several people have this address. If it belongs to a proxy or tunnel of yours, take the line out, set WABI_TRUSTED_PROXIES to it (docs/NETWORKING.md) and restart.");
            }
        } else if !state.owner_addresses.is_free(&address) && !leads_to_the_sign_in(request.method(), request.uri().path()) {
            return (StatusCode::FORBIDDEN, "This address is blocked by this server's operator").into_response();
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_app_and_the_sign_in_are_open_from_a_blocked_address() {
        for path in ["/", "/index.html", "/_app/immutable/a.js", "/channels/x", "/api/public/frontend-app-metadata", "/api/setup/status"] {
            assert!(leads_to_the_sign_in(&Method::GET, path), "{path}");
        }
        for path in ["/api/auth/login", "/api/auth/refresh", "/api/auth/recover"] {
            assert!(leads_to_the_sign_in(&Method::POST, path), "{path}");
        }
        for path in ["/api/channels", "/api/users", "/uploads/a.png", "/ws", "/socket.io/", "/mcp/x", "/metrics", "/api/auth/login"] {
            assert!(!leads_to_the_sign_in(&Method::GET, path), "{path}");
        }
        for path in ["/", "/api/auth/register", "/api/auth/guest", "/api/messages", "/api/public/x"] {
            assert!(!leads_to_the_sign_in(&Method::POST, path), "{path}");
        }
    }
}
