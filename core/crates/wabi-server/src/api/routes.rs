//! API router construction

use axum::{extract::State, response::IntoResponse, routing::get, Json, Router};
use serde::Serialize;
use std::sync::Arc;

use crate::state::AppState;

use super::{
    addons, admin, albums, auth, blobs, bots, cad, calls, channels, conversation_bots, conversation_notes, e2ee,
    community, emoji, field, file_offers, following, forum, friends, gallery, incidents, jobs, lan, media, messages, nodes,
    operator, payments, places, preview, privacy, project_tasks, public, push, server_center, standby, steam, sync,
    upload, user, voice_policy, wiki,
};
// lore is nested inside addons::routes (feature-gated there) — do not import here.

fn experimental_replication_enabled() -> bool {
    std::env::var("WABIDB_EXPERIMENTAL_REPLICATION")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes"))
}

/// Create the main API router with all routes
pub fn create_api_router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    // Build common routes
    let router = Router::new()
        .merge(super::service_access::routes(state.clone()))
        // Public routes (no auth)
        .nest("/public", public::routes(state.clone()))
        // Setup status (called on every page load)
        .nest("/setup", public::setup_routes(state.clone()))
        // Auth routes
        .nest("/auth", auth::routes(state.clone()))
        .nest("/invites", super::invites::routes(state.clone()))
        // Bot account routes (owner-only token lifecycle)
        .nest("/bot", bots::routes(state.clone()))
        .nest("/ai-connections", super::ai_connect::routes(state.clone()))
        .nest("/games", super::games::routes(state.clone()))
        // User routes
        .nest("/user", user::routes(state.clone()))
        .nest("/friends", friends::routes(state.clone()))
        .nest("/field", field::routes(state.clone()))
        .nest("/following", following::routes(state.clone()))
        // Member-visible privacy/retention contract
        .nest("/privacy", privacy::routes(state.clone()))
        // Operator-blind private-room device/key registry. The server stores
        // public device keys + wrapped room keys only, never room plaintext keys.
        .nest("/e2ee", e2ee::routes(state.clone()))
        // Channel routes
        .nest("/channels", channels::routes(state.clone()))
        .nest("/voice-policy", voice_policy::routes(state.clone()))
        .nest(
            "/conversation-notes",
            conversation_notes::routes(state.clone()),
        )
        // May bots change notes, whiteboards and albums in this DM or group
        .nest("/conversation-bot-workspace", conversation_bots::routes(state.clone()))
        // Who may send this person direct file offers
        .nest("/file-offers", file_offers::routes(state.clone()))
        // Message routes
        .nest("/messages", messages::routes(state.clone()))
        // Upload routes
        .nest("/upload", upload::routes(state.clone()))
        // Media album routes
        .nest("/albums", albums::routes(state.clone()))
        // Wiki page routes
        .nest("/wiki", wiki::routes(state.clone()))
        // Web Push: VAPID key, subscribe/unsubscribe, preferences, test
        .nest("/push", push::routes(state.clone()))
        .nest("/projects", project_tasks::routes(state.clone()))
        .nest("/workspace", super::workspace::routes(state.clone()))
        // Forum thread & post routes
        .nest("/forum", forum::routes(state.clone()))
        // Gallery work & feedback routes
        .nest("/gallery", gallery::routes(state.clone()))
        // Incident routes
        .nest("/incidents", incidents::routes(state.clone()))
        // Call-session routes (replaces WDB call-session reducers)
        .nest("/calls", calls::routes(state.clone()))
        // Admin routes (policy management, compression, runtime, payments)
        .nest("/admin", admin::routes(state.clone()))
        // Role-aware operational center (moderation, safety, privacy, storage)
        .nest("/server-center", server_center::routes(state.clone()))
        // Payment routes (non-custodial provider integration)
        .nest("/payments", payments::routes(state.clone()))
        // Helper node registry routes
        .nest("/nodes", nodes::routes(state.clone()))
        .nest("/community", community::routes(state.clone()))
        .nest("/boosters", super::boosters::routes(state.clone()))
        // Blob storage routes (content-addressed)
        .nest("/blobs", blobs::routes(state.clone()))
        // CAD preview conversion (authenticated, optional helper-backed)
        .nest("/cad", cad::routes(state.clone()))
        // Break-glass operator routes (loopback + WABI_OPERATOR_SECRET only)
        .nest("/operator", operator::routes(state.clone()))
        // The owner says that the server goes down for an update soon
        .nest("/downtime", super::downtime::routes())
        // Addon capability list/get + nested lore (when feature on).
        // Lore lives inside addons::routes as /addons/lore/... (A2).
        .nest("/addons", addons::routes(state.clone()))
        // Places registry (R7b) — always JSON, never SPA HTML fallthrough.
        .nest("/places", places::routes(state.clone()))
        // Emoji / sticker upload routes
        .nest("/emoji", emoji::routes(state.clone()))
        // Steam account, library and achievements (opt-in; 404 while the add-on is off)
        .nest("/steam", steam::routes(state.clone()));

    let router = router
        // User directory for assignee pickers (kanban board / task panels)
        .route("/users", axum::routing::get(admin::list_users))
        // Member-visible Translator Assist config (advertised URL only; never proxied)
        .route(
            "/translator-config",
            axum::routing::get(admin::member_translator_config),
        )
        // Media room routing (helper-node SFU assignment)
        .nest("/media", media::routes(state.clone()))
        // Job queue routes
        .nest("/jobs", jobs::routes(state.clone()))
        // Warm standby snapshot receive/status routes. Export/import/promotion
        // fail closed until a deletion-safe WabiDB live-state path exists.
        .nest("/standby", standby::routes(state.clone()));

    // The current WabiDB sync worker is not a complete live-replication path.
    // Do not expose its mutation endpoints merely because WABI_SYNC_TOKEN is
    // configured. Developer testing must opt in explicitly.
    let router = if experimental_replication_enabled() {
        tracing::warn!(
            "WABIDB_EXPERIMENTAL_REPLICATION is enabled; sync endpoints are experimental and do not provide HA"
        );
        router.nest("/sync", sync::routes(state.clone()))
    } else {
        router
    };

    // Routes of domain modules supplied by the host (none in the stock server).
    let router = crate::domain_modules::mount(router, &state);

    router
        // Whiteboard routes (image upload & file serving)
        .nest("/whiteboard", super::whiteboard::routes(state.clone()))
        // URL preview / image proxy (mounted at /url-preview and /image-proxy)
        .route("/url-preview", axum::routing::get(preview::url_preview))
        .route("/image-proxy", axum::routing::get(preview::image_proxy))
        // Profile media upload (banner, overlay, etc.)
        .route(
            "/upload-profile-media",
            axum::routing::post(upload::upload_profile_media),
        )
        // Profile picture upload (multipart POST, returns { profilePictureUrl })
        .route(
            "/upload-profile-picture",
            axum::routing::post(upload::upload_profile_picture),
        )
        // Animated background upload (images + video loops; returns { backgroundImageUrl })
        .route(
            "/upload-background-image",
            axum::routing::post(upload::upload_background_image),
        )
        // LAN acceleration routes (signed local route tokens)
        .nest("/lan", lan::routes(state.clone()))
        // Media/TURN routes
        .nest("/media-turn", media_routes(state.clone()))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::auth_extractor::signed_in_body_middleware))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::instance_operations::middleware))
        .layer(axum::middleware::map_response_with_state(state.clone(), crate::downtime::header))
}

/// Media routes (TURN credentials, file uploads)
fn media_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    use axum::routing::get;

    Router::new()
        .route(
            "/turn-credentials",
            get(super::auth::handle_turn_credentials),
        )
        .with_state(state)
}
