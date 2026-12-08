//! Default-deny fence: every API route refuses a caller with no credential
//! unless this file says, by name, why it does not.
//!
//! The route table is `docs/audits/authz-routes.json`, generated from the
//! router source by `scripts/security/generate_authz_matrix.py` and kept
//! current by `scripts/tests/test_authz_routes.py`. For each entry this suite
//! boots the real API router (`create_api_router`, paths without `/api`, as
//! the other contract suites do), sends one request with no credential and
//! requires 401 or 403. A route that answers anything else must be in exactly
//! one of the lists below; an entry that no longer names a route fails too.
use std::{collections::BTreeSet, net::SocketAddr, path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    extract::connect_info::ConnectInfo,
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::Value;
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};

/// Routes that serve an anonymous caller on purpose. One line each: why, and
/// the doc, code comment or test that says so. Nothing is asserted about their
/// status; they only have to exist in the table.
const PUBLIC_ROUTES: &[(&str, &str, &str)] = &[
    ("GET", "/public/build-info", "compile-time identity only; api/public.rs module doc \"no authentication required\", routes.rs \"Public routes (no auth)\""),
    ("GET", "/public/launch-page", "pre-login branding; api/public.rs module doc \"no authentication required\""),
    ("GET", "/public/frontend-app-metadata", "pre-login branding; api/public.rs module doc \"no authentication required\""),
    ("GET", "/public/backend-endpoints", "tells the client where the API lives; api/public.rs module doc \"no authentication required\""),
    ("GET", "/public/auth-policy", "login screen needs it before sign-in; api/public.rs module doc \"no authentication required\""),
    ("GET", "/setup/status", "first-run check on every page load (routes.rs comment); anonymous in tests/first_boot_onboarding.rs:89"),
    ("POST", "/auth/register", "anonymous by design, gated by auth policy/raid mode/IP limits (api/auth.rs:194-231; tests/first_boot_onboarding.rs)"),
    ("POST", "/auth/guest", "anonymous by design, gated by auth policy/raid mode/IP limits (api/auth.rs:276-285, 625-661)"),
    ("GET", "/addons/lore/health", "status only, no extractor (api/lore.rs health_check; guard-model primer Part 2, Intentional openness)"),
    ("GET", "/media/runtime", "client media capability snapshot, no secrets; anonymous 200 asserted in tests/turn_configuration_contract.rs:126"),
    ("GET", "/payments/access", "explicit unauthenticated branch \"Sign in to create payments.\" (api/payments/handlers.rs:69-76)"),
    ("GET", "/push/vapid-public-key", "VAPID public key; the only route not marked (auth) in the api/push.rs module doc"),
    ("GET", "/field/capability", "pilot probe: stub answers 404 to everyone unless WABI_FIELD_PILOT=1 (api/field.rs:219-226)"),
];

/// Routes that authenticate with something other than an account bearer
/// (password, refresh token, recovery code, node secret, pairing token,
/// operator secret, per-upload token, Steam ticket), or whose handler parses
/// the body before its guard runs, so an anonymous `{}` gets a status other
/// than 401/403. Each pins the exact status the anonymous caller gets with
/// `{}`, and, where a schema-valid body gets past the extractor, that body and
/// the status the guard then returns, so the guard itself is still exercised.
type Listed = (&'static str, &'static str, u16, Option<(&'static str, u16)>, &'static str);
const NON_ACCOUNT_OR_BODY_FIRST: &[Listed] = &[
    // Credential exchange: the body carries the credential.
    ("POST", "/auth/login", 422, Some((r#"{"username":"nobody","password":"wrong-password"}"#, 401)), "password login; credential is the body"),
    ("POST", "/auth/refresh", 422, Some((r#"{"refreshToken":"not-a-token"}"#, 401)), "refresh token accepted only in the body (guard-model primer Part 1)"),
    ("POST", "/auth/recover", 422, Some((r#"{"code":"not-a-code","userId":1}"#, 401)), "recovery code, no JWT by design (api/auth.rs:597-600)"),
    // Helper node, operator and upload capabilities.
    ("POST", "/nodes/join", 422, Some((r#"{"displayName":"n","publicKey":"k","reachability":"outbound_only","token":"not-a-pairing-token"}"#, 400)), "pairing token in the body; an unknown token is 400 (api/nodes.rs, nodes/mod.rs join_with_token)"),
    ("POST", "/nodes/{node_id}/media-advertisement", 422, Some((r#"{"provider":"livekit"}"#, 401)), "node secret header; body parsed first"),
    ("POST", "/jobs/claim", 422, Some((r#"{"capabilities":[],"nodeId":"n","nodeSecret":"wrong"}"#, 403)), "node id/secret in the body (api/jobs.rs:3-8)"),
    ("POST", "/jobs/{job_id}/result", 422, Some((r#"{"nodeId":"n","nodeSecret":"wrong","success":true}"#, 403)), "node id/secret in the body (api/jobs.rs:3-8)"),
    ("POST", "/media/rooms/{room_id}/active", 422, Some((r#"{"nodeId":"n","sfuEndpoint":"https://sfu.invalid"}"#, 403)), "node secret header + body node id (api/media.rs)"),
    ("POST", "/standby/snapshots", 422, Some((r#"{"manifest":{"snapshotId":"s","authorityNodeId":"a","createdAt":"2026-01-01T00:00:00Z","schemaVersion":1,"snapshotKind":"live_state","retentionAppliedAt":"2026-01-01T00:00:00Z","includedTables":[],"excludedTables":[],"payloadSha256":"00","encryption":{"version":1,"algorithm":"x","recipientNodeId":"n"}},"encryptedPayloadB64":""}"#, 401)), "standby node id/secret headers; body parsed first (api/standby.rs:100-105)"),
    ("POST", "/operator/reset-owner", 422, Some((r#"{"userId":1}"#, 403)), "loopback + WABI_OPERATOR_SECRET, no account (api/operator.rs:1-10); body parsed first"),
    ("PUT", "/upload/resumable/chunk", 400, None, "per-upload token in the query, parsed before the token check (api/upload.rs upload_chunk)"),
    ("GET", "/steam/link/callback", 404, None, "Steam OpenID return URL, authenticated by a one-time connection ticket; the Steam add-on is off by default"),
    // Account/admin guards that run after `Json(...)` has parsed the body.
    ("POST", "/addons/{id}/switch", 422, Some((r#"{"enabled":true}"#, 401)), "admin_auth after Json"),
    ("POST", "/addons/tailcat/enable", 422, Some((r#"{"confirm":true}"#, 401)), "admin_auth after Json"),
    ("PUT", "/addons/tailcat/keys/{key_id}/access", 422, Some((r#"{"allowed":true}"#, 401)), "admin_auth after Json"),
    ("PUT", "/addons/tailcat/port", 422, Some((r#"{"pipePort":7000}"#, 401)), "admin_auth after Json"),
    ("POST", "/admin/payments/blocks", 422, Some((r#"{"userId":1}"#, 401)), "admin guard after Json"),
    ("POST", "/admin/revoke/token", 422, Some((r#"{"jti":"j"}"#, 401)), "admin_auth after Json"),
    ("POST", "/admin/revoke/user", 422, Some((r#"{"userId":1}"#, 401)), "admin_auth_stepup after Json"),
    ("PUT", "/admin/service-access", 422, Some((r#"{"revision":"r","roles":[]}"#, 401)), "service_access::administrator after Json"),
    ("POST", "/admin/transfer-ownership", 422, Some((r#"{"userId":1}"#, 401)), "admin_auth_stepup after Json"),
    ("POST", "/admin/uploads/revoke", 422, Some((r#"{"filename":"f.png"}"#, 401)), "admin_auth after Json"),
    ("POST", "/admin/users/clear-login-lockout", 422, Some((r#"{"targetUserId":1}"#, 401)), "admin_auth after Json"),
    ("POST", "/admin/users/reset-password", 422, Some((r#"{"newPassword":"another-password","targetUserId":1}"#, 401)), "admin_auth after Json"),
    ("PUT", "/boosters/policy", 422, Some((r#"{"enabled":true}"#, 403)), "boosters::admin_gate after Json"),
    ("POST", "/invites", 422, Some((r#"{"expiresInHours":1}"#, 403)), "owner check after Json"),
    ("POST", "/nodes/pairing-tokens", 422, Some((r#"{"capabilities":[],"label":"l"}"#, 401)), "nodes::require_admin after Json (api/nodes.rs:102-107)"),
    ("POST", "/standby/snapshots/export", 422, Some((r#"{"recipientNodeId":"n"}"#, 401)), "standby::require_admin after Json"),
    ("POST", "/payments/access", 422, Some((r#"{"policy":{}}"#, 401)), "admit_payment_admin after Json and policy validation"),
    ("POST", "/payments/account-links", 422, Some((r#"{"pluginId":"p","providerAccountRef":"r"}"#, 401)), "authenticate_account after Json"),
    ("POST", "/payments/donations", 422, Some((r#"{"config":{}}"#, 401)), "payment admin guard after Json"),
    ("POST", "/payments/intents", 422, Some((r#"{"amountMinor":1}"#, 401)), "authenticate_account after Json"),
    ("POST", "/payments/user-blocks", 422, Some((r#"{"userId":1}"#, 401)), "payment admin guard after Json"),
    ("PUT", "/server-center/community-roles", 422, Some((r#"{"channelRoles":{},"expectedRevision":1,"roles":[]}"#, 401)), "staff/admin guard after Json"),
    ("PUT", "/server-center/members/{user_id}/roles", 422, Some((r#"{"roleIds":[]}"#, 401)), "admin guard after Json"),
    ("PUT", "/server-center/privacy", 422, Some((r#"{"analyticsMode":"a","defaultRetention":"r","externalProcessing":"e","privateContentAutomation":true,"reportEvidencePreservation":"p"}"#, 401)), "admin_auth after Json"),
    ("PUT", "/server-center/raid-mode", 422, Some((r#"{"minutes":5}"#, 401)), "staff guard after Json"),
    ("PUT", "/server-center/reaction-roles/{message_id}", 422, Some((r#"{"channelId":"c","rules":[]}"#, 401)), "admin_auth after Json"),
    ("POST", "/server-center/reports/{report_id}/action", 422, Some((r#"{"kind":"server_ban"}"#, 401)), "staff guard after Json"),
    ("POST", "/server-center/reports/{report_id}/comment", 422, Some((r#"{"body":"b"}"#, 401)), "staff guard after Json"),
    ("PUT", "/server-center/reports/{report_id}/status", 422, Some((r#"{"status":"open"}"#, 401)), "staff guard after Json"),
    ("PUT", "/server-center/rules", 422, Some((r#"{"materialChange":true,"requireAckBeforePosting":true,"text":"t"}"#, 401)), "admin guard after Json"),
    ("PUT", "/server-center/safety", 422, Some((r#"{"enabled":true,"rules":[]}"#, 401)), "admin_auth after Json"),
];

/// NOT AN APPROVAL. Routes that still answer an anonymous caller and whose
/// openness waits on an owner decision nobody has taken yet
/// (docs/plans/2026-12-08-authorization-adjudication.md, "Not asked, left
/// unchanged"; docs/audits/2026-11-hardening-backlog.md). Being listed here
/// does not mean the route is meant to be public. Each entry: what an anonymous
/// caller gets, and who relies on the route being open. The suite passes for
/// them but prints them on every run, and fails if an entry no longer names a
/// route or the route starts refusing the anonymous caller (then move it out of
/// this list: delete it, or into PUBLIC_ROUTES once the owner says it is public).
const OPEN_PENDING_OWNER_DECISION: &[(&str, &str, &str, &str)] = &[
    ("GET", "/addons",
     "the add-on inventory: ids, names, versions, enabled/compiled flags, runtime env names and frontend contributions of every enabled add-on (F-08)",
     "no anonymous caller found: frontend addonInventory.ts/addonDetection.ts run signed in and send a bearer when they have one; tests/workspace_contract.rs reads it anonymously; kept open because the adjudication plan reserves F-08 for the owner"),
    ("GET", "/addons/{id}",
     "one add-on's capability record, or 404 naming the id when it is not enabled (F-08)",
     "no anonymous caller found: frontend addons/loader.ts fetchAddonManifest runs signed in and sends a bearer when it has one; kept open with GET /addons (F-08)"),
    ("GET", "/blobs/{hash}",
     "the stored file bytes of any blob whose hash the caller knows",
     "helper nodes: helper_client.rs blob_mirror job downloads it from the primary with no credential"),
    ("GET", "/blobs/{hash}/meta",
     "the blob's metadata: original name, MIME type, size, upload time, uploader user id, channel id, message id, storage node ids",
     "helper nodes: helper_client.rs blob_mirror job reads originalName/mimeType from it with no credential"),
];

/// Mount conditions (the `gate` column of the table). A route whose gate is
/// not active in this build/environment must not be mounted: the suite
/// asserts 404 for it instead of skipping it silently. When it is active the
/// route is probed like any other.
const GATES: &[(&str, &str)] = &[
    ("feature:wabi-lore", "Lore add-on routes, compiled only with --features wabi-lore/addons (api/addons.rs:440-441)"),
    ("env:WABIDB_EXPERIMENTAL_REPLICATION", "/sync/* is nested only when this is truthy at router build (api/routes.rs); tests never set it"),
    ("env:WABI_FIELD_PILOT", "field session routes exist only with WABI_FIELD_PILOT=1 (api/field.rs:219-227); tests never set it"),
    ("env-unset:WABI_FIELD_PILOT", "the disabled-pilot /field/capability stub replaces them otherwise"),
];

fn table() -> Vec<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../docs/audits/authz-routes.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    let doc: Value = serde_json::from_str(&text).expect("authz-routes.json is JSON");
    doc["routes"].as_array().expect("routes array").clone()
}

fn env_truthy(name: &str, accept: &[&str]) -> bool {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .is_some_and(|value| accept.contains(&value.as_str()))
}

/// Whether a mount condition holds for the router this test builds.
fn gate_active(gate: &str) -> bool {
    match gate {
        "feature:wabi-lore" => cfg!(feature = "wabi-lore"),
        // api/routes.rs experimental_replication_enabled()
        "env:WABIDB_EXPERIMENTAL_REPLICATION" => {
            env_truthy("WABIDB_EXPERIMENTAL_REPLICATION", &["1", "true", "yes"])
        }
        // api/field.rs pilot_enabled()
        "env:WABI_FIELD_PILOT" => env_truthy("WABI_FIELD_PILOT", &["1"]),
        "env-unset:WABI_FIELD_PILOT" => !env_truthy("WABI_FIELD_PILOT", &["1"]),
        other => panic!("authz-routes.json uses gate `{other}`, which this suite does not know; add it to GATES and gate_active"),
    }
}

/// A plausible value for a path parameter. Most handlers authenticate before
/// they parse the path, but a typed `Path` that fails would answer 400 first,
/// so use values that parse as the common id types.
fn fill(path: &str) -> String {
    path.split('/')
        .map(|segment| {
            if segment.starts_with("{*") {
                "notes/readme.txt".to_string()
            } else if segment.starts_with('{') {
                "1".to_string()
            } else {
                segment.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "authz-default-deny-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    )
}

async fn anonymous(app: &Router, method: &str, path: &str) -> (StatusCode, String) {
    anonymous_with(app, method, path, "{}").await
}

/// One request with no credential. `body` is sent, with a JSON content type,
/// only on methods that take one.
async fn anonymous_with(app: &Router, method: &str, path: &str, body: &str) -> (StatusCode, String) {
    let method = if method == "ANY" { "GET" } else { method };
    let method = Method::from_bytes(method.as_bytes()).unwrap();
    let with_body = matches!(method, Method::POST | Method::PUT | Method::PATCH);
    let mut req = Request::builder().method(method).uri(path);
    if with_body {
        req = req.header("content-type", "application/json");
    }
    let mut req = req
        .body(if with_body { Body::from(body.to_string()) } else { Body::empty() })
        .unwrap();
    // Loopback peer: the most trusted position an anonymous caller can be in
    // (operator routes also require their secret).
    let peer: SocketAddr = "127.0.0.1:40000".parse().unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));
    let res = tokio::time::timeout(Duration::from_secs(20), app.clone().oneshot(req))
        .await
        .unwrap_or_else(|_| panic!("{path} did not answer within 20 s"))
        .unwrap();
    let status = res.status();
    let body = to_bytes(res.into_body(), 64 * 1024).await.unwrap_or_default();
    let mut text = String::from_utf8_lossy(&body).into_owned();
    text.truncate(160);
    (status, text)
}

#[tokio::test(flavor = "multi_thread")]
async fn every_api_route_refuses_an_anonymous_caller_unless_listed() {
    let routes = table();
    assert!(routes.len() > 300, "route table looks truncated: {} entries", routes.len());
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());

    let key = |r: &Value| (r["method"].as_str().unwrap().to_string(), r["path"].as_str().unwrap().to_string());
    let in_table: BTreeSet<(String, String)> = routes.iter().map(key).collect();

    // Stale exceptions: every entry must still name a route in the table.
    let mut failures = Vec::new();
    let mut listed = BTreeSet::new();
    for (method, path, _) in PUBLIC_ROUTES {
        if !in_table.contains(&(method.to_string(), path.to_string())) {
            failures.push(format!("stale PUBLIC_ROUTES entry {method} {path}: no such route in authz-routes.json"));
        }
        if !listed.insert((method.to_string(), path.to_string())) {
            failures.push(format!("{method} {path} is listed twice"));
        }
    }
    for (method, path, _, _, _) in NON_ACCOUNT_OR_BODY_FIRST {
        if !in_table.contains(&(method.to_string(), path.to_string())) {
            failures.push(format!("stale NON_ACCOUNT_OR_BODY_FIRST entry {method} {path}: no such route in authz-routes.json"));
        }
        if !listed.insert((method.to_string(), path.to_string())) {
            failures.push(format!("{method} {path} is listed in more than one list"));
        }
    }
    for (method, path, _, _) in OPEN_PENDING_OWNER_DECISION {
        if !in_table.contains(&(method.to_string(), path.to_string())) {
            failures.push(format!("stale OPEN_PENDING_OWNER_DECISION entry {method} {path}: no such route in authz-routes.json"));
        }
        if !listed.insert((method.to_string(), path.to_string())) {
            failures.push(format!("{method} {path} is listed in more than one list"));
        }
    }
    let gates_in_table: BTreeSet<&str> = routes.iter().filter_map(|r| r["gate"].as_str()).collect();
    for (gate, _) in GATES {
        if !gates_in_table.contains(gate) {
            failures.push(format!("stale GATES entry {gate}: no route in authz-routes.json has it"));
        }
    }
    for gate in &gates_in_table {
        if !GATES.iter().any(|(listed, _)| listed == gate) {
            failures.push(format!("gate {gate} is used by authz-routes.json but not listed in GATES"));
        }
    }

    // Paths answered by a route that is mounted here, so an unmounted variant
    // of the same method+path (api/field.rs capability stub) is not asserted
    // to 404.
    let mounted: BTreeSet<(String, String)> = routes
        .iter()
        .filter(|r| r["gate"].as_str().map_or(true, gate_active))
        .map(key)
        .collect();

    let mut probed = 0usize;
    let mut pending = Vec::new();
    for route in &routes {
        let (method, path) = key(route);
        let source = route["source"].as_str().unwrap();
        let uri = fill(&path);
        if let Some(gate) = route["gate"].as_str() {
            if !gate_active(gate) {
                if mounted.contains(&(method.clone(), path.clone())) {
                    continue;
                }
                let (status, _) = anonymous(&app, &method, &uri).await;
                if status != StatusCode::NOT_FOUND && status != StatusCode::METHOD_NOT_ALLOWED {
                    failures.push(format!(
                        "{method} {path} ({source}) has gate {gate}, which is off here, yet answered {status}"
                    ));
                }
                continue;
            }
        }
        probed += 1;
        let (status, body) = anonymous(&app, &method, &uri).await;
        if PUBLIC_ROUTES.iter().any(|(m, p, _)| *m == method && *p == path) {
            continue;
        }
        if let Some((_, _, expected, probe, _)) = NON_ACCOUNT_OR_BODY_FIRST
            .iter()
            .find(|(m, p, _, _, _)| *m == method && *p == path)
        {
            if status.as_u16() != *expected {
                failures.push(format!(
                    "{method} {path} ({source}) is listed as answering {expected} to an anonymous caller but answered {status}: {body}"
                ));
            }
            if let Some((valid, denied)) = probe {
                let (status, body) = anonymous_with(&app, &method, &uri, valid).await;
                if status.as_u16() != *denied {
                    failures.push(format!(
                        "{method} {path} ({source}) with a schema-valid body and no credential should be refused with {denied} but answered {status}: {body}"
                    ));
                }
            }
            continue;
        }
        if let Some((_, _, gets, relies)) = OPEN_PENDING_OWNER_DECISION
            .iter()
            .find(|(m, p, _, _)| *m == method && *p == path)
        {
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                failures.push(format!(
                    "{method} {path} ({source}) is listed in OPEN_PENDING_OWNER_DECISION but now refuses an anonymous caller ({status}); remove the entry"
                ));
            } else {
                pending.push(format!(
                    "{method} {path} answered {status}; anonymous caller gets: {gets}; relied on by: {relies}"
                ));
            }
            continue;
        }
        if status != StatusCode::UNAUTHORIZED && status != StatusCode::FORBIDDEN {
            failures.push(format!(
                "{method} {path} ({source}) answered {status} to a request with no credential: {body}\n    \
                 Make the handler refuse an anonymous caller (AuthUser, admin_auth, channel_access::*), \
                 or, only if it is meant to be public, add it to PUBLIC_ROUTES with the reason."
            ));
        }
    }
    // Written to stderr directly, not through eprintln!, so the test harness
    // does not capture it: these routes stay visible on every run.
    if !pending.is_empty() {
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "authz default-deny: {} route(s) open to an anonymous caller PENDING OWNER DECISION (not approved):\n  {}",
            pending.len(),
            pending.join("\n  ")
        );
    }
    assert!(probed > 250, "only {probed} routes were probed");
    assert!(failures.is_empty(), "{} default-deny failures:\n  {}", failures.len(), failures.join("\n  "));
}

