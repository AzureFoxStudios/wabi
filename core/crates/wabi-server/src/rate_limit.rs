use axum::{
    extract::{ConnectInfo, MatchedPath, State},
    http::{header::FORWARDED, HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use governor::{
    clock::Clock, middleware::NoOpMiddleware, state::keyed::DefaultKeyedStateStore,
    DefaultKeyedRateLimiter, Quota, RateLimiter,
};
use serde_json::json;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CLEANUP_INTERVAL: Duration = Duration::from_secs(60);
const UNMATCHED_ROUTE: &str = "<unmatched>";
/// Somebody with a registered device, before they say who they are.
const MEMBER: &str = "member";
type RateLimitKey = (IpAddr, String);
type KeyedLimiter<C> = RateLimiter<
    RateLimitKey,
    DefaultKeyedStateStore<RateLimitKey>,
    C,
    NoOpMiddleware<<C as Clock>::Instant>,
>;

fn cleanup_if_due<C: Clock>(limiter: &KeyedLimiter<C>, last_cleanup: &Mutex<Instant>) {
    let mut last_cleanup = last_cleanup.lock().unwrap_or_else(|e| e.into_inner());
    if last_cleanup.elapsed() >= CLEANUP_INTERVAL {
        // Governor removes only buckets that have completely refilled.
        // Evicting arbitrary active keys would give them a fresh burst.
        limiter.retain_recent();
        *last_cleanup = Instant::now();
    }
}

#[derive(Clone)]
pub struct RateLimitState {
    limiter: Arc<DefaultKeyedRateLimiter<(IpAddr, String)>>,
    /// For all people together behind a proxy that nobody named, where they only
    /// load the page and its files (`with_shared_pages`).
    shared_pages: Option<Arc<DefaultKeyedRateLimiter<(IpAddr, String)>>>,
    last_cleanup: Arc<Mutex<Instant>>,
    trusted_proxies: TrustedProxyConfig,
    /// The key this server signs sessions and device proofs with.
    signing_key: Option<Arc<str>>,
    /// Everybody who comes through private access has this computer's own address.
    private_access: Option<Arc<wabi_tailcat::TailcatManager>>,
}

const UPLOADED_FILE_ROUTE: &str = "/uploads/{filename}";

/// Where strangers behind a shared address could use up everybody's requests
/// just by guessing passwords.
const SIGN_IN_ROUTE: &str = "/api/auth/login";
const STEP_UP_ROUTE: &str = "/api/auth/stepup";
const CHANGE_PASSWORD_ROUTE: &str = "/api/auth/change-password";
/// Never limited: the owner's way back in. A code is 122 random bits, so
/// guessing one is hopeless at any speed, and checking one costs next to
/// nothing.
const RECOVERY_ROUTE: &str = "/api/auth/recover";

#[derive(Clone, Debug, Default)]
pub(crate) struct TrustedProxyConfig {
    /// Only proxies controlled by the operator may supply forwarding headers.
    proxies: Vec<ipnet::IpNet>,
}

impl TrustedProxyConfig {
    pub(crate) fn from_env() -> Self {
        Self {
            proxies: std::env::var("WABI_TRUSTED_PROXIES")
                .unwrap_or_default()
                .split(',')
                .filter_map(|value| Self::entry(value).ok())
                .collect(),
        }
    }

    /// `192.0.2.0/24`, or one plain address.
    fn entry(value: &str) -> Result<ipnet::IpNet, ipnet::AddrParseError> {
        let value = value.trim();
        value.parse().or_else(|error| value.parse::<IpAddr>().map(Into::into).map_err(|_| error))
    }

    /// Entries of the setting that name nothing. A proxy that is misspelled
    /// here is not trusted, and then everybody has its address.
    fn unreadable(setting: &str) -> Vec<&str> {
        setting
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty() && Self::entry(value).is_err())
            .collect()
    }

    /// An IPv4 address may arrive as IPv6 (`::ffff:127.0.0.1`) where one
    /// socket serves both.
    pub(crate) fn trusts(&self, ip: IpAddr) -> bool {
        let same = ip.to_canonical();
        self.proxies.iter().any(|net| net.contains(&ip) || net.contains(&same))
    }

    #[cfg(test)]
    pub(crate) fn from_trusted_proxies(proxies: Vec<ipnet::IpNet>) -> Self {
        Self { proxies }
    }

    /// Forwarding headers from this machine or a private network that nobody
    /// configured: almost certainly the operator's own proxy.
    fn is_hidden_proxy(&self, headers: &HeaderMap, peer: SocketAddr) -> bool {
        let near = match peer.ip().to_canonical() {
            IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
            IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
        };
        near && (headers.contains_key("x-forwarded-for") || headers.contains_key(FORWARDED))
            && !self.trusts(peer.ip())
    }

    /// Extract the client IP, respecting trusted proxies.
    /// Empty trusted_proxies: client IP = socket peer address (headers ignored).
    /// Non-empty + peer trusted: use the rightmost untrusted XFF entry.
    /// Non-empty + peer untrusted: client IP = socket peer address.
    pub(crate) fn client_ip(&self, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
        let peer_ip = peer.ip();
        if self.proxies.is_empty() {
            // No trusted proxies configured — ignore all forwarding headers.
            return peer_ip;
        }

        // Check if the peer is a trusted proxy.
        if !self.trusts(peer_ip) {
            return peer_ip;
        }

        // Repeated header fields are one ordered chain. A trusted proxy may
        // append a separate field after a caller-supplied one.
        if headers.contains_key("x-forwarded-for") {
            for value in headers.get_all("x-forwarded-for").iter().rev() {
                let Ok(xff) = value.to_str() else {
                    return peer_ip;
                };
                for entry in xff.split(',').rev() {
                    let Ok(ip) = entry.trim().parse::<IpAddr>() else {
                        return peer_ip;
                    };
                    if !self.trusts(ip) {
                        return ip;
                    }
                }
            }
            // An ambiguous/all-trusted XFF cannot be overridden by Forwarded.
            return peer_ip;
        }

        // Without XFF, apply the same right-to-left trust rule to Forwarded.
        for value in headers.get_all(FORWARDED).iter().rev() {
            let Ok(forwarded) = value.to_str() else {
                return peer_ip;
            };
            for element in forwarded.split(',').rev() {
                let mut for_values = element.split(';').filter_map(|part| {
                    let (name, value) = part.trim().split_once('=')?;
                    name.eq_ignore_ascii_case("for").then_some(value.trim())
                });
                let Some(value) = for_values.next() else {
                    return peer_ip;
                };
                if for_values.next().is_some() {
                    return peer_ip;
                }
                let Some(ip) = forwarded_ip(value) else {
                    return peer_ip;
                };
                if !self.trusts(ip) {
                    return ip;
                }
            }
        }

        peer_ip
    }
}

fn forwarded_ip(value: &str) -> Option<IpAddr> {
    let value = if value.starts_with('"') {
        value.strip_prefix('"')?.strip_suffix('"')?
    } else {
        value
    };
    value
        .parse::<IpAddr>()
        .ok()
        .or_else(|| value.parse::<SocketAddr>().ok().map(|address| address.ip()))
        .or_else(|| value.strip_prefix('[')?.strip_suffix(']')?.parse().ok())
}

impl RateLimitState {
    fn quota(requests_per_second: u32, burst: u32) -> Quota {
        Quota::per_second(
            std::num::NonZeroU32::new(requests_per_second)
                .unwrap_or(std::num::NonZeroU32::new(10).unwrap()),
        )
        .allow_burst(
            std::num::NonZeroU32::new(burst).unwrap_or(std::num::NonZeroU32::new(20).unwrap()),
        )
    }

    /// Behind the operator's own proxy, when nobody told the server about it, all
    /// people have one address. Loading the page and its files then has this wider
    /// limit, or one stranger could keep everybody from opening Wabi. Everything
    /// else, above all where a password is typed, keeps the ordinary one.
    pub fn with_shared_pages(mut self, requests_per_second: u32, burst: u32) -> Self {
        self.shared_pages = Some(Arc::new(RateLimiter::keyed(Self::quota(requests_per_second, burst))));
        self
    }

    pub fn new(requests_per_second: u32, burst: u32) -> Self {
        Self {
            limiter: Arc::new(RateLimiter::keyed(Self::quota(requests_per_second, burst))),
            shared_pages: None,
            last_cleanup: Arc::new(Mutex::new(Instant::now())),
            trusted_proxies: TrustedProxyConfig::default(),
            signing_key: None,
            private_access: None,
        }
    }

    /// A device that proves it has signed in before gets its own share of
    /// sign-in requests, and a session its own share of step-up requests,
    /// whatever others behind the same address do.
    pub fn with_device_proofs(mut self, key: &str) -> Self {
        self.signing_key = Some(key.into());
        self
    }

    /// Whoever comes through private access is counted for themselves (`private_visitor`).
    pub fn with_private_access(mut self, tailcat: &Arc<wabi_tailcat::TailcatManager>) -> Self {
        self.private_access = Some(tailcat.clone());
        self
    }

    /// Who this is, if they come through private access: everybody with an invitation
    /// together, each signed-in member for themselves, and the members who did not sign
    /// in yet together (`MEMBER`). None of them shares a count with the owner, who uses the server
    /// on the computer where it runs and has the same address.
    fn private_visitor(&self, headers: &HeaderMap, peer: SocketAddr) -> Option<String> {
        let door = self.private_access.as_ref()?;
        if door.came_invited(headers, &peer) {
            return Some("invited".into());
        }
        door.came_as_member(headers, &peer).then(|| {
            let signed_in = self.signing_key.as_deref().and_then(|key| crate::device_proof::session_of(key, headers));
            signed_in.map_or_else(|| MEMBER.into(), |(user_id, _)| format!("{MEMBER} {user_id}"))
        })
    }

    /// Many people are behind this one address and nothing says which of them asks: a
    /// picture or a live connection comes without a sign-in. They share a wider limit.
    fn stands_for_many(&self, headers: &HeaderMap, peer: SocketAddr) -> bool {
        match self.private_visitor(headers, peer) {
            Some(visitor) => visitor == MEMBER,
            None => self.trusted_proxies.is_hidden_proxy(headers, peer),
        }
    }

    pub fn with_trusted_proxies(mut self) -> Self {
        let setting = std::env::var("WABI_TRUSTED_PROXIES").unwrap_or_default();
        for value in TrustedProxyConfig::unreadable(&setting) {
            tracing::warn!("WABI_TRUSTED_PROXIES: `{value}` is not an address or a range such as 127.0.0.1/32, so it is ignored.");
        }
        self.trusted_proxies = TrustedProxyConfig::from_env();
        self
    }

    #[cfg(test)]
    pub(crate) fn from_trusted_proxies(mut self, proxies: Vec<ipnet::IpNet>) -> Self {
        self.trusted_proxies = TrustedProxyConfig::from_trusted_proxies(proxies);
        self
    }

    /// Where a password is typed, strangers behind a shared address must not
    /// use up the requests of a known device or a signed-in person.
    fn own_shares(&self, headers: &HeaderMap, address: IpAddr, route: &str) -> Vec<RateLimitKey> {
        let Some(secret) = self.signing_key.as_deref() else { return vec![] };
        match route {
            // One for each account at each address. A proof is handed out at
            // every sign-in, so a share for each proof would grow for ever, and
            // one without the address would be used up by whoever copied it.
            SIGN_IN_ROUTE => crate::device_proof::read(secret, headers)
                .iter()
                .map(|proof| (address, format!("{route}#{}", proof.user_id)))
                .collect(),
            STEP_UP_ROUTE | CHANGE_PASSWORD_ROUTE => {
                crate::device_proof::session_of(secret, headers)
                    .map(|(user_id, sign_in)| {
                        let nowhere = IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED);
                        (nowhere, format!("{route}#{user_id}#{sign_in}"))
                    })
                    .into_iter()
                    .collect()
            }
            _ => vec![],
        }
    }

    fn cleanup_if_due(&self) {
        // The shared one holds an entry or two for each hidden proxy, nothing to clean.
        cleanup_if_due(self.limiter.as_ref(), &self.last_cleanup);
    }

    pub async fn check_rate_limit(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        route: &str,
    ) -> Result<(), Response> {
        if route == RECOVERY_ROUTE {
            return Ok(());
        }
        self.cleanup_if_due();
        let visitor = self.private_visitor(headers, peer);
        let (address, name) = match &visitor {
            Some(visitor) => (IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), format!("{route} {visitor}")),
            None => (address_group(self.trusted_proxies.client_ip(headers, peer)), route.to_owned()),
        };
        // Its own share first. When that is used up, by a copied proof or token
        // perhaps, the address share still serves.
        for own in self.own_shares(headers, address, route) {
            if self.limiter.check_key(&own).is_ok() {
                return Ok(());
            }
        }
        let key = (address, name);
        let limiter = match &self.shared_pages {
            Some(shared)
                if (route == UNMATCHED_ROUTE || route == UPLOADED_FILE_ROUTE)
                    && self.stands_for_many(headers, peer) =>
            {
                shared
            }
            _ => &self.limiter,
        };

        if limiter.check_key(&key).is_err() {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "error": "Rate limit exceeded. Please slow down.",
                    "type": "RateLimitExceeded"
                })),
            )
                .into_response());
        }

        Ok(())
    }
}

/// Admission IP denies share the rate limiter's trusted-proxy interpretation.
/// A direct peer's forwarding headers cannot change its identity.
pub fn trusted_client_ip(headers: &HeaderMap, peer: SocketAddr) -> String {
    TrustedProxyConfig::from_env()
        .client_ip(headers, peer)
        // A server that listens on both kinds of addresses sees an old one in a new coat.
        .to_canonical()
        .to_string()
}

/// The visitor's address, with the same trust rules as the rate limiter.
pub(crate) fn trusted_client_address(headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    static WARNED: std::sync::Once = std::sync::Once::new();
    let policy = TrustedProxyConfig::from_env();
    if policy.is_hidden_proxy(headers, peer) {
        WARNED.call_once(|| {
            tracing::warn!(
                "Sign-ins arrive through a proxy or tunnel at {}, so every visitor has the same address here and one attacker can make others wait. If that proxy is yours, set WABI_TRUSTED_PROXIES to its address (docs/NETWORKING.md) and restart.",
                peer.ip()
            )
        });
    }
    policy.client_ip(headers, peer)
}

/// One IPv6 customer owns at least a whole /64, so that counts as one address.
pub(crate) fn address_group(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => {
            let [a, b, c, d, ..] = v6.segments();
            IpAddr::V6(std::net::Ipv6Addr::new(a, b, c, d, 0, 0, 0, 0))
        }
        v4 => v4,
    }
}

pub async fn rate_limit_middleware(
    State(rate_limit_state): State<RateLimitState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    request: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    // A cold SPA load needs more requests than the API burst allows. Exempt
    // only GET/HEAD files verified against this build's immutable assets;
    // arbitrary fallback paths and missing asset versions stay rate limited.
    // The emoji pictures are the same kind of file: opening the picker once
    // asks for about a hundred.
    if request.extensions().get::<MatchedPath>().is_none()
        && (crate::app_router::embedded_immutable_asset(request.method(), request.uri()).is_some()
            || crate::app_router::is_embedded_emoji_file(request.method(), request.uri()))
    {
        return next.run(request).await;
    }
    // Router middleware runs after route matching. Parameters and fallback
    // paths must share their allowance instead of creating a bucket per URL.
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str)
        .unwrap_or(UNMATCHED_ROUTE);

    if let Err(response) = rate_limit_state
        .check_rate_limit(&headers, peer, route)
        .await
    {
        return response;
    }

    next.run(request).await
}

/// Whether a request names a connection the way this server does. Whether there is one is
/// looked up later (`live_requests`); only one that names none opens another.
fn names_a_connection(query: &str) -> bool {
    query.split('&').find_map(|part| part.strip_prefix("sid="))
        .is_some_and(|name| name.len() == crate::socketio::LIVE_NAME_CHARS && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')))
}

/// The live connection answers before the limit above is asked. Opening one costs a
/// stranger nothing and the server a place to keep it, so that has a limit of its
/// own. A request of an open connection (it names its `sid`) passes; what comes
/// through it is counted for each account (`event_budget`).
pub async fn live_connection_middleware(
    State((limit, shared)): State<(RateLimitState, RateLimitState)>,
    peer: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    request: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    let opens = request.uri().path().starts_with("/socket.io")
        && !names_a_connection(request.uri().query().unwrap_or_default());
    if let (true, Some(axum::Extension(ConnectInfo(peer)))) = (opens, peer) {
        // Behind the operator's own proxy, when nobody told the server about it, all
        // people have one address, and so have the members who use private access. They
        // share a wider limit, or one stranger could keep everybody out.
        let limit = if limit.stands_for_many(request.headers(), peer) { shared } else { limit };
        if let Err(response) = limit.check_rate_limit(request.headers(), peer, "/socket.io").await {
            return response;
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request, routing::get, Router};
    use tower::ServiceExt;

    async fn request(app: &Router, path: &str, peer: &str) -> StatusCode {
        app.clone()
            .oneshot(
                Request::get(path)
                    .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
    }

    fn test_router(state: RateLimitState) -> Router {
        Router::new()
            .nest(
                "/api",
                Router::new()
                    .route("/channels/{channel}/messages/{id}", get(|| async { "ok" }))
                    .route("/users/{id}", get(|| async { "ok" })),
            )
            .route("/uploads/{filename}", get(|| async { "ok" }))
            .fallback(|| async { "fallback" })
            .layer(axum::middleware::from_fn_with_state(
                state,
                rate_limit_middleware,
            ))
    }

    /// The owner's own app, everybody with an invitation and every member have the same
    /// address here. What one of them uses up is their own.
    #[tokio::test]
    async fn whoever_comes_through_private_access_is_counted_for_themselves() {
        let dir = tempfile::tempdir().unwrap();
        let tailcat = wabi_tailcat::TailcatManager::new(3001, dir.path());
        let state = RateLimitState::new(1, 2).with_shared_pages(1, 5).with_device_proofs("key").with_private_access(&tailcat);
        let peer: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let bearer = |user: &str| {
            let claims = serde_json::json!({"sub": user, "username": user, "jti": "a1.b", "iat": 0, "exp": 9_999_999_999_i64, "is_guest": false, "isGuest": false});
            let token = jsonwebtoken::encode(&Default::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(b"key")).unwrap();
            format!("Bearer {token}")
        };
        let who = |door: Option<&str>, signed_in: Option<&str>| {
            let mut headers = HeaderMap::new();
            if let Some(door) = door { headers.insert(wabi_tailcat::forwarder::PIPE_AUTH_HEADER, door.parse().unwrap()); }
            if let Some(user) = signed_in { headers.insert(axum::http::header::AUTHORIZATION, bearer(user).parse().unwrap()); }
            headers
        };
        let (members, invited) = (tailcat.pipe_auth_token_for_tests(), tailcat.invited_token_for_tests());
        let everybody = [
            who(None, Some("1")), who(Some(members), Some("2")), who(Some(members), Some("3")), who(Some(members), None), who(Some(invited), None),
        ];
        for route in ["/api/users", SIGN_IN_ROUTE] {
            for (n, headers) in everybody.iter().enumerate() {
                for asked in 0..3 {
                    assert_eq!(state.check_rate_limit(headers, peer, route).await.is_ok(), asked < 2, "{route}, number {n}, {asked}");
                }
            }
        }
        // Another name does not give somebody with an invitation a count of their own.
        assert!(state.check_rate_limit(&who(Some(invited), Some("4")), peer, "/api/users").await.is_err());
        // A mark that nobody here gave is none.
        assert!(state.check_rate_limit(&who(Some("made up"), Some("5")), peer, "/api/users").await.is_err());
        // Pictures come without a sign-in, for all members together.
        for asked in 0..6 {
            assert_eq!(state.check_rate_limit(&everybody[3], peer, UPLOADED_FILE_ROUTE).await.is_ok(), asked < 5);
        }
        assert!(state.check_rate_limit(&everybody[0], peer, UPLOADED_FILE_ROUTE).await.is_ok());
    }

    #[tokio::test]
    async fn changing_nested_parameters_upload_names_and_unmatched_paths_cannot_reset_burst() {
        let state = RateLimitState::new(1, 1);
        let app = test_router(state.clone());
        for (first, second) in [
            (
                "/api/channels/general/messages/1",
                "/api/channels/random/messages/2?nonce=another",
            ),
            ("/uploads/one.png", "/uploads/two.png"),
            ("/unknown/one", "/unknown/two"),
        ] {
            assert_eq!(request(&app, first, "192.0.2.1:1234").await, StatusCode::OK);
            assert_eq!(
                request(&app, second, "192.0.2.1:5678").await,
                StatusCode::TOO_MANY_REQUESTS,
                "changing the concrete path must retain the template allowance"
            );
        }
        assert_eq!(state.limiter.len(), 3);
    }

    #[tokio::test]
    async fn separate_route_templates_and_client_addresses_keep_independent_bursts() {
        let state = RateLimitState::new(1, 1);
        let app = test_router(state.clone());
        assert_eq!(
            request(&app, "/api/users/one", "192.0.2.1:1234").await,
            StatusCode::OK
        );
        assert_eq!(
            request(&app, "/api/users/two", "192.0.2.1:5678").await,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            request(&app, "/api/channels/general/messages/1", "192.0.2.1:1234").await,
            StatusCode::OK
        );
        assert_eq!(
            request(&app, "/api/users/two", "192.0.2.2:1234").await,
            StatusCode::OK
        );
        assert_eq!(state.limiter.len(), 3);
    }

    #[tokio::test]
    async fn timed_cleanup_does_not_refresh_an_exhausted_bucket() {
        let state = RateLimitState::new(1, 1);
        let peer = "192.0.2.1:1234".parse().unwrap();
        assert!(state
            .check_rate_limit(&HeaderMap::new(), peer, "/api/users/{id}")
            .await
            .is_ok());
        *state.last_cleanup.lock().unwrap() = Instant::now() - CLEANUP_INTERVAL;
        assert!(state
            .check_rate_limit(&HeaderMap::new(), peer, "/api/users/{id}")
            .await
            .is_err());
        assert_eq!(state.limiter.len(), 1);
        assert!(state.last_cleanup.lock().unwrap().elapsed() < CLEANUP_INTERVAL);
    }

    #[test]
    fn timed_cleanup_removes_fully_refilled_idle_buckets() {
        let clock = governor::clock::FakeRelativeClock::default();
        let limiter: KeyedLimiter<_> = RateLimiter::dashmap_with_clock(
            Quota::per_second(std::num::NonZeroU32::new(1).unwrap()),
            &clock,
        );
        let key = ("192.0.2.1".parse().unwrap(), "/api/users/{id}".into());
        assert!(limiter.check_key(&key).is_ok());
        assert!(limiter.check_key(&key).is_err());
        let last_cleanup = Mutex::new(Instant::now() - CLEANUP_INTERVAL);
        cleanup_if_due(&limiter, &last_cleanup);
        assert_eq!(limiter.len(), 1, "an exhausted bucket must survive cleanup");
        clock.advance(Duration::from_secs(3));
        *last_cleanup.lock().unwrap() = Instant::now() - CLEANUP_INTERVAL;
        cleanup_if_due(&limiter, &last_cleanup);
        assert_eq!(limiter.len(), 0);
        assert!(last_cleanup.lock().unwrap().elapsed() < CLEANUP_INTERVAL);
    }

    #[tokio::test]
    async fn cold_boot_assets_do_not_exhaust_the_unmatched_allowance_but_missing_versions_do() {
        let state = RateLimitState::new(1, 1);
        let app = test_router(state.clone());
        let asset = crate::app_router::embedded_immutable_sample_path()
            .expect("frontend build must contain an immutable JS asset");
        for index in 0..40 {
            assert_eq!(
                request(&app, &format!("{asset}?load={index}"), "192.0.2.1:1234").await,
                StatusCode::OK
            );
        }
        assert_eq!(state.limiter.len(), 0);
        assert_eq!(
            request(
                &app,
                "/_app/immutable/chunks/absent-one.js",
                "192.0.2.1:1234"
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(
            request(
                &app,
                "/_app/immutable/chunks/absent-two.js",
                "192.0.2.1:1234"
            )
            .await,
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    #[tokio::test]
    async fn emoji_files_in_the_build_are_exempt_but_missing_ones_are_not() {
        let state = RateLimitState::new(1, 1);
        let app = test_router(state.clone());
        for index in 0..100 {
            assert_eq!(
                request(&app, &format!("/openmoji/emojis.json?load={index}"), "192.0.2.1:1234").await,
                StatusCode::OK
            );
        }
        for _ in 0..60 {
            assert_eq!(request(&app, "/stickers/angry.png", "192.0.2.1:1234").await, StatusCode::OK);
        }
        assert_eq!(state.limiter.len(), 0);
        assert_eq!(request(&app, "/openmoji/png/absent-1.png", "192.0.2.1:1234").await, StatusCode::OK);
        assert_eq!(
            request(&app, "/openmoji/../index.html", "192.0.2.1:1234").await,
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    #[test]
    fn a_proxy_nobody_configured_is_noticed() {
        let mut headers = HeaderMap::new();
        let near: SocketAddr = "172.18.0.5:1234".parse().unwrap();
        let none = TrustedProxyConfig::default();
        assert!(!none.is_hidden_proxy(&headers, near));
        headers.insert("x-forwarded-for", "198.51.100.20".parse().unwrap());
        assert!(none.is_hidden_proxy(&headers, near));
        assert!(!none.is_hidden_proxy(&headers, "198.51.100.1:1234".parse().unwrap()));
        let set = TrustedProxyConfig::from_trusted_proxies(vec!["172.16.0.0/12".parse().unwrap()]);
        assert!(!set.is_hidden_proxy(&headers, near));
    }

    #[test]
    fn a_plain_address_or_an_ipv4_one_inside_ipv6_names_a_proxy_too() {
        assert!(TrustedProxyConfig::unreadable("127.0.0.1, ::1, 172.16.0.0/12,, ").is_empty());
        assert_eq!(TrustedProxyConfig::unreadable("127.0.0.1/99, caddy,10.0.0.1"), ["127.0.0.1/99", "caddy"]);
        let entry = |value| TrustedProxyConfig::entry(value).unwrap();
        assert_eq!(entry("127.0.0.1").to_string(), "127.0.0.1/32");
        assert_eq!(entry("::1").to_string(), "::1/128");
        let policy = TrustedProxyConfig::from_trusted_proxies(vec![entry("127.0.0.1")]);
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "198.51.100.20".parse().unwrap());
        for (peer, seen) in [
            ("127.0.0.1:1234", "198.51.100.20"),
            ("[::ffff:127.0.0.1]:1234", "198.51.100.20"),
            ("127.0.0.2:1234", "127.0.0.2"),
            ("[::ffff:192.0.2.1]:1234", "::ffff:192.0.2.1"),
        ] {
            assert_eq!(policy.client_ip(&headers, peer.parse().unwrap()).to_string(), seen);
        }
    }

    #[test]
    fn direct_or_untrusted_peers_cannot_supply_a_forwarded_identity() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "198.51.100.20".parse().unwrap());
        headers.insert(FORWARDED, "for=198.51.100.21".parse().unwrap());
        let peer = "192.0.2.1:1234".parse().unwrap();
        let mut state = RateLimitState::new(1, 1);
        assert_eq!(state.trusted_proxies.client_ip(&headers, peer), peer.ip());
        state.trusted_proxies =
            TrustedProxyConfig::from_trusted_proxies(vec!["10.0.0.0/8".parse().unwrap()]);
        assert_eq!(state.trusted_proxies.client_ip(&headers, peer), peer.ip());
    }

    /// One IPv6 customer owns a whole /64 and could take a new address for
    /// every request.
    #[tokio::test]
    async fn addresses_of_one_ipv6_network_share_one_allowance() {
        let app = test_router(RateLimitState::new(1, 1));
        for (peer, expected) in [
            ("[2001:db8:1:1::1]:1234", StatusCode::OK),
            ("[2001:db8:1:1:ffff::2]:1234", StatusCode::TOO_MANY_REQUESTS),
            ("[2001:db8:1:2::1]:1234", StatusCode::OK),
            ("[::ffff:192.0.2.1]:1234", StatusCode::OK),
            ("192.0.2.1:1234", StatusCode::TOO_MANY_REQUESTS),
            ("192.0.2.2:1234", StatusCode::OK),
        ] {
            assert_eq!(request(&app, "/api/users/one", peer).await, expected, "{peer}");
        }
    }

    #[test]
    fn trusted_peer_uses_rightmost_untrusted_address_and_canonicalizes_ipv6() {
        let mut state = RateLimitState::new(1, 1);
        state.trusted_proxies =
            TrustedProxyConfig::from_trusted_proxies(vec!["10.0.0.0/8".parse().unwrap()]);
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "198.51.100.20, 2001:0db8:0:0:0:0:0:1, 10.1.0.1"
                .parse()
                .unwrap(),
        );
        assert_eq!(
            state
                .trusted_proxies
                .client_ip(&headers, "10.2.0.1:1234".parse().unwrap())
                .to_string(),
            "2001:db8::1"
        );
    }

    #[test]
    fn trusted_proxy_appended_fields_win_over_spoofed_leftmost_fields() {
        let policy = TrustedProxyConfig::from_trusted_proxies(vec!["10.0.0.0/8".parse().unwrap()]);
        let peer = "10.0.0.2:1234".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "198.51.100.99".parse().unwrap());
        headers.append(
            "x-forwarded-for",
            "198.51.100.20, 10.0.0.1".parse().unwrap(),
        );
        assert_eq!(
            policy.client_ip(&headers, peer).to_string(),
            "198.51.100.20"
        );

        headers.clear();
        headers.insert(FORWARDED, "for=198.51.100.99;proto=https".parse().unwrap());
        headers.append(
            FORWARDED,
            "For=\"[2001:db8::1]:4711\";proto=https, for=10.0.0.1"
                .parse()
                .unwrap(),
        );
        assert_eq!(policy.client_ip(&headers, peer).to_string(), "2001:db8::1");
        headers.clear();
        headers.insert(
            FORWARDED,
            "for=198.51.100.99;proto=https, for=198.51.100.20;proto=https"
                .parse()
                .unwrap(),
        );
        assert_eq!(
            policy.client_ip(&headers, peer).to_string(),
            "198.51.100.20"
        );
    }

    #[test]
    fn malformed_or_all_trusted_xff_cannot_fall_back_to_spoofed_forwarded() {
        let policy = TrustedProxyConfig::from_trusted_proxies(vec!["10.0.0.0/8".parse().unwrap()]);
        let peer: SocketAddr = "10.0.0.2:1234".parse().unwrap();
        for xff in ["198.51.100.99, malformed", "10.0.0.1", "", "unknown"] {
            let mut headers = HeaderMap::new();
            headers.insert("x-forwarded-for", xff.parse().unwrap());
            headers.insert(FORWARDED, "for=198.51.100.99".parse().unwrap());
            assert_eq!(policy.client_ip(&headers, peer), peer.ip(), "{xff}");
        }
    }

    #[test]
    fn forwarded_preserves_address_forms_and_rejects_ambiguous_rightmost_elements() {
        let policy = TrustedProxyConfig::from_trusted_proxies(vec!["10.0.0.0/8".parse().unwrap()]);
        let peer: SocketAddr = "10.0.0.2:1234".parse().unwrap();
        for (forwarded, expected) in [
            ("for=198.51.100.20", "198.51.100.20"),
            ("for=\"198.51.100.20:4711\"", "198.51.100.20"),
            ("for=\"[2001:db8::1]\"", "2001:db8::1"),
            ("for=\"[2001:db8::1]:4711\"", "2001:db8::1"),
            ("for=198.51.100.99, for=unknown", "10.0.0.2"),
            ("for=198.51.100.99, for=_hidden", "10.0.0.2"),
            ("for=198.51.100.99, for=\"malformed", "10.0.0.2"),
            ("for=198.51.100.99, by=10.0.0.1", "10.0.0.2"),
            ("for=198.51.100.99;for=198.51.100.20", "10.0.0.2"),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(FORWARDED, forwarded.parse().unwrap());
            assert_eq!(
                policy.client_ip(&headers, peer).to_string(),
                expected,
                "{forwarded}"
            );
        }
    }

    /// How many of ten requests get through, each said to come from somebody else.
    async fn let_through(app: &Router, path: &str, peer: &str) -> usize {
        let mut passed = 0;
        for visitor in 1..=10 {
            let request = Request::get(path)
                .header("x-forwarded-for", format!("203.0.113.{visitor}"))
                .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                .body(Body::empty())
                .unwrap();
            passed += usize::from(app.clone().oneshot(request).await.unwrap().status() == StatusCode::OK);
        }
        passed
    }

    #[tokio::test]
    async fn people_behind_a_proxy_nobody_named_can_still_open_the_page() {
        let app = test_router(RateLimitState::new(1, 2).with_shared_pages(1, 6));
        assert_eq!(let_through(&app, "/", "127.0.0.1:1").await, 6);
        assert_eq!(let_through(&app, "/uploads/picture.png", "127.0.0.1:1").await, 6);
        // Everything else stays as narrow as it was.
        assert_eq!(let_through(&app, "/api/users/one", "127.0.0.1:1").await, 2);
        // A stranger from the internet cannot claim to be a proxy.
        assert_eq!(let_through(&app, "/", "198.51.100.7:1").await, 2);
        // A proxy that was named: each visitor has an allowance of their own.
        let named = RateLimitState::new(1, 2)
            .with_shared_pages(1, 6)
            .from_trusted_proxies(vec!["127.0.0.1/32".parse().unwrap()]);
        assert_eq!(let_through(&test_router(named), "/", "127.0.0.1:1").await, 10);
    }

    #[tokio::test]
    async fn spoofed_forwarding_headers_cannot_refresh_a_direct_clients_burst() {
        let app = test_router(RateLimitState::new(1, 1));
        for (spoof, expected) in [
            ("198.51.100.1", StatusCode::OK),
            ("198.51.100.2", StatusCode::TOO_MANY_REQUESTS),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::get("/api/users/one")
                        .header("x-forwarded-for", spoof)
                        .extension(ConnectInfo("192.0.2.1:1234".parse::<SocketAddr>().unwrap()))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
        }
    }

    #[tokio::test]
    async fn opening_live_connections_is_limited_and_open_ones_go_on() {
        let app = Router::new().route("/socket.io/", get(|| async { "opened" })).route("/other", get(|| async { "there" }))
            .layer(axum::middleware::from_fn_with_state((RateLimitState::new(1, 3), RateLimitState::new(1, 5)), live_connection_middleware));
        let ask = |path: &'static str, peer: &'static str| {
            let mut request = Request::builder().uri(path).body(Body::empty()).unwrap();
            request.extensions_mut().insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
            let app = app.clone();
            async move { app.oneshot(request).await.unwrap().status() }
        };
        let open = "/socket.io/?EIO=4&transport=polling";
        for _ in 0..3 {
            assert_eq!(ask(open, "192.0.2.1:1").await, StatusCode::OK);
        }
        assert_eq!(ask(open, "192.0.2.1:2").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(ask("/socket.io/?EIO=4&transport=polling&sid=AAAAAAAAAAAAAAHs00000000000000000000000000000000", "192.0.2.1:2").await, StatusCode::OK);
        assert_eq!(ask("/socket.io/?EIO=4&transport=polling&sid=abc", "192.0.2.1:2").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(ask("/other", "192.0.2.1:2").await, StatusCode::OK);
        assert_eq!(ask(open, "192.0.2.2:1").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn people_behind_a_proxy_nobody_named_share_the_wider_limit() {
        let app = Router::new().route("/socket.io/", get(|| async { "opened" }))
            .layer(axum::middleware::from_fn_with_state((RateLimitState::new(1, 2), RateLimitState::new(1, 5)), live_connection_middleware));
        let mut opened = 0;
        for _ in 0..8 {
            let mut request = Request::builder().uri("/socket.io/?EIO=4").header("x-forwarded-for", "203.0.113.9").body(Body::empty()).unwrap();
            request.extensions_mut().insert(ConnectInfo("127.0.0.1:1".parse::<SocketAddr>().unwrap()));
            opened += usize::from(app.clone().oneshot(request).await.unwrap().status() == StatusCode::OK);
        }
        assert_eq!(opened, 5);
    }
}
