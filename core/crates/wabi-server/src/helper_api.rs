//! Helper-side LAN-facing API (Phase 5D).
//!
//! When a helper advertises `--lan-reachable-at`, it starts a minimal axum
//! listener on that address.  Incoming requests from LAN clients must present
//! a `SignedLocalRouteToken` (minted by the primary) in the
//! `x-wabi-local-route-token` header.  The helper verifies the HMAC signature
//! using the same JWT secret as the authority, so it can accept traffic without
//! phoning home.
//!
//! Currently this endpoint is just a verification gate (skeleton).  Future
//! iterations can add actual blob relay, media room proxy, or cache read
//! handlers guarded by the token.

use axum::{
    extract::{Query, Request},
    http::StatusCode,
    middleware::{self, Next},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{net::SocketAddr, sync::Arc};
use tracing::{error, info, warn};

use crate::lan::{verify_token, SignedLocalRouteToken};

/// Shared state for the helper API.
pub struct HelperApiState {
    /// The HMAC secret (same as the authority's JWT secret).
    pub jwt_secret: String,
    /// This helper. A pass names the one helper it was made for.
    pub node_id: String,
}

impl HelperApiState {
    /// A genuine, unexpired pass for this helper.
    fn accepts(&self, token: &SignedLocalRouteToken) -> bool {
        if !verify_token(&self.jwt_secret, token) {
            warn!("[helper-api] Token signature verification failed");
            return false;
        }
        if token.node_id != self.node_id {
            warn!("[helper-api] Token is for another helper");
            return false;
        }
        if token.expires_at < chrono::Utc::now().timestamp() {
            warn!("[helper-api] Token expired");
            return false;
        }
        true
    }
}

/// Information returned by the health / introspection endpoint.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenVerifyResponse {
    pub valid: bool,
    pub node_id: String,
    pub capability: String,
    pub resource_id: String,
    pub expires_at: i64,
    pub user_id: i64,
}

fn helper_router(jwt_secret: String, node_id: String) -> Router {
    let state = Arc::new(HelperApiState { jwt_secret, node_id });
    Router::new()
        .route("/health", get(health_check))
        .route("/verify-token", get(verify_token_handler))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            extract_and_validate_token,
        ))
        .with_state(state)
}

/// Start the helper-side API listener on `bind_addr`.
///
/// Returns the bound [`tokio::task::JoinHandle`] so the caller can await
/// shutdown or select! against it.
pub fn start_helper_api(bind_addr: SocketAddr, jwt_secret: String, node_id: String) -> tokio::task::JoinHandle<()> {
    let app = helper_router(jwt_secret, node_id);
    let handle = tokio::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(bind_addr).await {
            Ok(l) => l,
            Err(e) => {
                error!("[helper-api] Failed to bind {}: {}", bind_addr, e);
                return;
            }
        };
        info!("[helper-api] Listening on {}", bind_addr);
        if let Err(e) = axum::serve(listener, app).await {
            error!("[helper-api] Server error: {}", e);
        }
    });

    handle
}

/// Health check endpoint (no token required).
async fn health_check() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "mode": "helper" }))
}

/// Parse and verify the token from the query parameter `token`.
async fn verify_token_handler(
    axum::extract::State(state): axum::extract::State<Arc<HelperApiState>>,
    Query(params): Query<TokenQuery>,
) -> Result<Json<TokenVerifyResponse>, StatusCode> {
    let token: SignedLocalRouteToken =
        serde_json::from_str(&params.token).map_err(|_| StatusCode::BAD_REQUEST)?;

    if !state.accepts(&token) {
        return Err(StatusCode::FORBIDDEN);
    }

    Ok(Json(TokenVerifyResponse {
        valid: true,
        node_id: token.node_id,
        capability: token.capability.to_string(),
        resource_id: token.resource_id,
        expires_at: token.expires_at,
        user_id: token.user_id,
    }))
}

#[derive(Debug, Deserialize)]
struct TokenQuery {
    token: String,
}

/// Middleware: look for `x-wabi-local-route-token` header, verify it,
/// and inject the decoded token into request extensions so downstream
/// handlers can read it.
///
/// Non-`/health` requests without a valid token get 403.
async fn extract_and_validate_token(
    axum::extract::State(state): axum::extract::State<Arc<HelperApiState>>,
    req: Request,
    next: Next,
) -> impl IntoResponse {
    // Health check bypasses token validation.
    let path = req.uri().path();
    if path == "/health" {
        return next.run(req).await;
    }

    let token_header = match req.headers().get("x-wabi-local-route-token") {
        Some(h) => match h.to_str() {
            Ok(s) => s.to_string(),
            Err(_) => {
                warn!("[helper-api] Invalid token header encoding");
                return StatusCode::BAD_REQUEST.into_response();
            }
        },
        None => {
            warn!("[helper-api] Missing x-wabi-local-route-token header");
            return StatusCode::FORBIDDEN.into_response();
        }
    };

    let token: SignedLocalRouteToken = match serde_json::from_str(&token_header) {
        Ok(t) => t,
        Err(e) => {
            warn!("[helper-api] Token JSON parse error: {}", e);
            return StatusCode::BAD_REQUEST.into_response();
        }
    };

    if !state.accepts(&token) {
        return StatusCode::FORBIDDEN.into_response();
    }

    // Token is valid — inject it for downstream use.
    let mut req = req;
    req.extensions_mut().insert(token);
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    fn pass(node_id: &str, expires_in: i64) -> SignedLocalRouteToken {
        let now = chrono::Utc::now().timestamp();
        let mut token = SignedLocalRouteToken {
            authority_node_id: "authority".into(),
            node_id: node_id.into(),
            node_endpoint: "192.0.2.1:4000".into(),
            capability: crate::lan::LocalCapability::CacheRead,
            resource_id: "r".into(),
            user_id: 7,
            issued_at: now,
            expires_at: now + expires_in,
            signature: String::new(),
        };
        crate::lan::sign_token("secret", &mut token);
        token
    }

    async fn ask(header: Option<&SignedLocalRouteToken>, query: &SignedLocalRouteToken) -> StatusCode {
        let query = serde_json::to_string(query).unwrap();
        let mut request = Request::get(format!("/verify-token?token={}", urlencoding::encode(&query)));
        if let Some(token) = header {
            request = request.header("x-wabi-local-route-token", serde_json::to_string(token).unwrap());
        }
        helper_router("secret".into(), "me".into())
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn a_pass_opens_only_the_helper_it_names() {
        let mine = pass("me", 60);
        assert_eq!(ask(Some(&mine), &mine).await, StatusCode::OK);
        let other = pass("another-helper", 60);
        assert_eq!(ask(Some(&other), &mine).await, StatusCode::FORBIDDEN, "another helper's pass at the door");
        assert_eq!(ask(Some(&mine), &other).await, StatusCode::FORBIDDEN, "another helper's pass as the question");
        assert_eq!(ask(None, &mine).await, StatusCode::FORBIDDEN, "no pass");
        let old = pass("me", -60);
        assert_eq!(ask(Some(&old), &mine).await, StatusCode::FORBIDDEN, "an old pass");
        let renamed = SignedLocalRouteToken { node_id: "me".into(), ..pass("another-helper", 60) };
        assert_eq!(ask(Some(&renamed), &mine).await, StatusCode::FORBIDDEN, "a pass changed by hand");
    }
}
