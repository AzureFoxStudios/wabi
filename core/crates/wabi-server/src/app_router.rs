//! Full application router (health/metrics + API + WS + uploads + static SPA
//! fallback + middleware). Lives in the lib crate so integration tests can
//! exercise `serve_static` — the fallback is wired here, not inside
//! `create_api_router`. Extracted verbatim from `main.rs` (Phase 1 boot
//! optimization); no behavior change beyond the boot-brand injection and the
//! sw.js/manifest cache-header fixes documented in
//! docs/plans/2026-08-26-boot-optimization.md.

use crate::auth_extractor::OptionalAuthUser;
use crate::link_preview::{self, LeadsTo};
use crate::state::{AppState, ComposedIndexCache};
use axum::{
    body::{Body, Bytes},
    extract::{ConnectInfo, DefaultBodyLimit, MatchedPath, Request, State},
    http::{header, header::CACHE_CONTROL, header::CONTENT_TYPE, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use http_body_util::{BodyExt, Limited};
use rust_embed::RustEmbed;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use wabidb::engine::wabi_store::WabiStore;

/// Middleware: a request that the server could not answer gets a line in its log. That names the
/// path only: the query can hold a key, that of a signed file link, for one. The others get no
/// line. Two for each of them were most of what a quiet server wrote to its disk.
async fn log_what_failed(request: Request, next: axum::middleware::Next) -> Response {
    let (method, uri, start) = (request.method().clone(), request.uri().clone(), std::time::Instant::now());
    let response = next.run(request).await;
    if response.status().is_server_error() {
        let (path, status, ms) = (crate::upload_links::log_uri(&uri), response.status(), start.elapsed().as_millis());
        tracing::error!("{method} {path} was answered with {status} after {ms} ms");
    }
    response
}

/// Serve a file from the uploads directory.
async fn serve_upload(
    auth: OptionalAuthUser,
    axum::extract::Path(filename): axum::extract::Path<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    upload_response(filename, auth, uri, state, Method::GET, headers).await
}

async fn head_upload(
    auth: OptionalAuthUser,
    axum::extract::Path(filename): axum::extract::Path<String>,
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    upload_response(filename, auth, uri, state, Method::HEAD, headers).await
}

async fn upload_response(
    filename: String,
    auth: OptionalAuthUser,
    uri: Uri,
    state: Arc<AppState>,
    method: Method,
    request_headers: HeaderMap,
) -> Response {
    if filename.contains('/') || filename.contains('\\') || filename.contains("..") {
        return (StatusCode::BAD_REQUEST, "Invalid filename").into_response();
    }
    let (query, wants_small) = crate::small_copies::split_query(uri.query().unwrap_or(""));
    // First of all, so that a stranger learns nothing about the file.
    if let Err(refusal) = crate::upload_links::admit(&state, auth.0.as_ref(), &filename, Some(query), method == Method::GET).await {
        return refusal;
    }
    // Denial wins even when final bytes have already been removed.
    if state.upload_registry.is_revoked(&filename).await {
        return (StatusCode::GONE, "File has been revoked").into_response();
    }
    if state.upload_registry.is_lost(&filename).await {
        return not_there(&state, &filename).await;
    }
    let uploads_dir = PathBuf::from(&state.config.uploads_dir);
    let file_path = uploads_dir.join(&filename);
    let (canonical, file_canonical) = tokio::join!(
        tokio::fs::canonicalize(&uploads_dir),
        tokio::fs::canonicalize(&file_path)
    );
    let canonical = canonical.ok();
    let file_canonical = file_canonical.ok();
    match (canonical, file_canonical) {
        (Some(root), Some(file)) if file.starts_with(&root) => {}
        (Some(_), Some(_)) => return (StatusCode::FORBIDDEN, "Forbidden").into_response(),
        _ => return not_there(&state, &filename).await,
    }
    let metadata = match tokio::fs::symlink_metadata(&file_path).await {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => metadata,
        Ok(_) => return (StatusCode::FORBIDDEN, "Forbidden").into_response(),
        Err(_) => return not_there(&state, &filename).await,
    };
    let canonical_record = match state.wdb.engine().projection_state().get(
        wabidb::projections::upload_assets::INDEX,
        filename.as_bytes(),
    ) {
        Ok(record) => record,
        Err(error) => {
            tracing::error!(%error, "the record of an upload could not be read");
            return (StatusCode::SERVICE_UNAVAILABLE, "The file could not be checked").into_response();
        }
    };
    let etag = if let Some(record) = canonical_record {
        let record = match wabidb::projections::upload_assets::decode(&record) {
            Ok(record) if record.filename == filename => record,
            _ => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Upload record differs from file",
                )
                    .into_response()
            }
        };
        // Other bytes than the uploaded ones.
        if record.size != metadata.len() {
            return not_there(&state, &filename).await;
        }
        // Somebody wrote to it. Mostly a moment settles whether it is still the uploaded file. A
        // long film goes out meanwhile, and no device keeps it under the name of the uploaded bytes.
        let mut is_untouched = state.upload_registry.is_untouched(&filename, &metadata).await;
        if !is_untouched {
            crate::lost_uploads::look_for_a_moment(&state).await;
            if state.upload_registry.is_lost(&filename).await {
                return not_there(&state, &filename).await;
            }
            is_untouched = state.upload_registry.is_untouched(&filename, &metadata).await;
        }
        is_untouched.then(|| format!("\"sha256-{}\"", record.sha256))
    } else {
        None
    };
    let mime = mime_guess::from_path(&file_path).first_or_octet_stream();
    // Everything above was decided about the photo. Only what is sent differs, and without a small
    // copy it is the photo.
    let small = if wants_small { small_copy(&state, &filename, etag.as_deref()).await } else { None };
    let (file_path, metadata, etag, mime) = match small {
        Some((path, metadata, etag, mime)) => (path, metadata, Some(etag), mime.to_owned()),
        None => (file_path, metadata, etag, mime.as_ref().to_owned()),
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, mime.parse().unwrap());
    headers.insert(
        header::CONTENT_LENGTH,
        metadata.len().to_string().parse().unwrap(),
    );
    for (name, value) in crate::api::upload::upload_response_headers() {
        headers.insert(name, value);
    }
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    // Revocable canonical bytes may be cached only with revalidation.
    // Legacy files have no durable digest and cannot be cached.
    headers.insert(
        header::CACHE_CONTROL,
        if etag.is_some() {
            "private, no-cache"
        } else {
            "private, no-store"
        }
        .parse()
        .unwrap(),
    );
    if let Some(etag) = etag {
        headers.insert(header::ETAG, etag.parse().unwrap());
        if request_headers
            .get(header::IF_NONE_MATCH)
            .is_some_and(|value| value.as_bytes() == etag.as_bytes())
        {
            return (StatusCode::NOT_MODIFIED, headers).into_response();
        }
    }
    headers.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    if method == Method::HEAD {
        return (StatusCode::OK, headers).into_response();
    }
    // One byte range lets a client read part of a large file, such as the
    // directory at the end of an archive, without downloading all of it.
    let total = metadata.len();
    let range = match request_headers.get(header::RANGE) {
        None => None,
        Some(value) => match value.to_str().ok().and_then(|v| upload_byte_range(v, total)) {
            Some(range) => Some(range),
            None => {
                headers.insert(
                    header::CONTENT_RANGE,
                    format!("bytes */{total}").parse().unwrap(),
                );
                headers.remove(header::CONTENT_LENGTH);
                return (StatusCode::RANGE_NOT_SATISFIABLE, headers).into_response();
            }
        },
    };
    let mut file = match tokio::fs::File::open(&file_path).await {
        Ok(file) => file,
        Err(_) => return not_there(&state, &filename).await,
    };
    let (status, start, length) = match range {
        Some((start, end)) => {
            headers.insert(
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{total}").parse().unwrap(),
            );
            (StatusCode::PARTIAL_CONTENT, start, end - start + 1)
        }
        None => (StatusCode::OK, 0, total),
    };
    headers.insert(header::CONTENT_LENGTH, length.to_string().parse().unwrap());
    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "Could not read file").into_response();
    }
    let stream = futures::stream::try_unfold((file, length), |(mut file, left)| async move {
        if left == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        let mut buffer = vec![0_u8; left.min(64 * 1024) as usize];
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            Ok(None)
        } else {
            Ok(Some((
                Bytes::copy_from_slice(&buffer[..count]),
                (file, left - count as u64),
            )))
        }
    });
    (status, headers, Body::from_stream(stream)).into_response()
}

/// There is nothing to hand out. Nobody may have deleted it: then a copy on somebody's own device
/// stays, and they see that one (`uploadHandler` in `frontend/static/sw.js`).
async fn not_there(state: &AppState, filename: &str) -> Response {
    let registry = &state.upload_registry;
    // It can have been deleted a moment ago.
    if registry.is_revoked(filename).await {
        return (StatusCode::GONE, "File has been revoked").into_response();
    }
    if registry.get(filename).await.is_none() {
        return (StatusCode::NOT_FOUND, "File not found").into_response();
    }
    let lost = [(crate::lost_uploads::HEADER, "lost")];
    (StatusCode::NOT_FOUND, lost, "This file is not on the server any more").into_response()
}

/// The small copy of a photo that may be opened. Its mark for caches comes from the photo's: a copy is
/// saved once and never changed. A photo without a mark (an old file) is not kept anywhere, and has none.
async fn small_copy(
    state: &AppState,
    photo: &str,
    photo_etag: Option<&str>,
) -> Option<(PathBuf, std::fs::Metadata, String, &'static str)> {
    let digest = photo_etag?.trim_matches('"');
    let copy = state.small_copies.of(photo)?;
    let path = state.small_copies.path(photo, &copy);
    let metadata = tokio::fs::symlink_metadata(&path).await.ok().filter(|found| found.is_file())?;
    Some((path, metadata, format!("\"small-{digest}\""), copy.kind.mime()))
}

/// `bytes=start-end`, `bytes=start-` or `bytes=-count` as inclusive offsets
/// within a file of `total` bytes. Several ranges at once are not served.
fn upload_byte_range(value: &str, total: u64) -> Option<(u64, u64)> {
    let (start, end) = value.trim().strip_prefix("bytes=")?.split_once('-')?;
    if total == 0 || end.contains(',') {
        return None;
    }
    if start.is_empty() {
        let count: u64 = end.parse().ok()?;
        if count == 0 {
            return None;
        }
        return Some((total.saturating_sub(count), total - 1));
    }
    let start: u64 = start.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end.is_empty() {
        total - 1
    } else {
        end.parse::<u64>().ok()?.min(total - 1)
    };
    (end >= start).then_some((start, end))
}

/// Embedded static assets from frontend build
#[derive(RustEmbed)]
#[folder = "../../../frontend/build"]
#[exclude = "*.gitkeep"]
struct StaticAssets;

/// Whether this is a read of an emoji or sticker file that is really in this build.
/// The picker shows dozens of them at once.
pub(crate) fn is_embedded_emoji_file(method: &Method, uri: &Uri) -> bool {
    let path = uri.path().trim_start_matches('/');
    (method == Method::GET || method == Method::HEAD)
        && (path.starts_with("openmoji/") || path.starts_with("stickers/"))
        && !path.contains("..")
        && StaticAssets::get(path).is_some()
}

/// Serve only build-versioned public assets at an Anchor. The Authority owns
/// index.html and its injected community branding; a missing asset must be
/// fetched from the Authority so differing binary builds remain usable.
pub(crate) fn embedded_immutable_asset(method: &Method, uri: &Uri) -> Option<Response> {
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    let path = uri.path().strip_prefix("/_app/immutable/")?;
    if path.is_empty()
        || path.contains("..")
        || path.contains("//")
        || !path.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'-' | b'.')
        })
    {
        return None;
    }
    let asset = StaticAssets::get(&format!("_app/immutable/{path}"))?;
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let length = asset.data.len();
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        match asset.data {
            std::borrow::Cow::Borrowed(bytes) => Body::from(Bytes::from_static(bytes)),
            std::borrow::Cow::Owned(bytes) => Body::from(bytes),
        }
    };
    Response::builder()
        .header(CONTENT_TYPE, mime.as_ref())
        .header(CACHE_CONTROL, "public, max-age=31536000, immutable")
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header("x-wabi-anchor-static", "local")
        .body(body)
        .ok()
}

#[cfg(test)]
pub(crate) fn embedded_immutable_sample_path() -> Option<String> {
    StaticAssets::iter()
        .find(|path| path.starts_with("_app/immutable/") && path.ends_with(".js"))
        .map(|path| format!("/{path}"))
}

#[cfg(test)]
mod embedded_immutable_tests {
    use super::{embedded_immutable_asset, takes_brotli};
    use axum::http::{header, HeaderMap, Method, Uri};

    #[test]
    fn brotli_goes_only_to_a_browser_that_takes_it() {
        for (sent, takes) in [
            ("gzip, deflate, br, zstd", true),
            ("BR;q=0.5", true),
            ("br;q=0", false),
            ("br; q=0.000, gzip", false),
            ("gzip, brotli-like", false),
            ("identity", false),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, sent.parse().unwrap());
            assert_eq!(takes_brotli(&headers), takes, "{sent}");
        }
        assert!(!takes_brotli(&HeaderMap::new()));
    }

    #[test]
    fn only_exact_public_immutable_paths_are_local() {
        for path in [
            "/",
            "/api/auth/me",
            "/_app/immutable/../index.html",
            "/_app/immutable/%2e%2e/index.html",
            "/_app/immutable//chunks/app.js",
            "/_app/immutable/chunks/absent-version.js",
        ] {
            let uri = path.parse::<Uri>().unwrap();
            assert!(embedded_immutable_asset(&Method::GET, &uri).is_none(), "{path}");
        }
        let existing = super::embedded_immutable_sample_path().unwrap();
        let uri = existing.parse::<Uri>().unwrap();
        assert!(embedded_immutable_asset(&Method::GET, &uri).is_some());
        assert!(embedded_immutable_asset(&Method::HEAD, &uri).is_some());
        assert!(embedded_immutable_asset(&Method::POST, &uri).is_none());
    }
}

/// Build the CORS layer based on `WABI_CORS_ORIGINS`.
///
/// - If `WABI_CORS_ORIGINS` is set to a non-empty, comma-separated list of
///   origins, only those exact origins are allowed (with credentials).
/// - If unset/empty, mirror the request Origin — but ONLY when it is a safe
///   local origin (localhost, 127.0.0.1, or a Tailscale 100.x address). This
///   keeps dev/self-host convenient without reflecting arbitrary attacker
///   origins on a publicly reachable, unconfigured server.
/// The header that carries a resumable upload's per-upload token (api/upload.rs).
pub(crate) const UPLOAD_TOKEN_HEADER: &str = "x-upload-token";

fn build_cors_layer() -> CorsLayer {
    let allowed_origins = std::env::var("WABI_CORS_ORIGINS")
        .ok()
        .map(|s| {
            s.split(',')
                .map(|o| o.trim().to_string())
                .filter(|o| !o.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let allow_origin = match allowed_origins {
        Some(origins) => {
            let parsed = origins
                .iter()
                .filter_map(|o| o.parse::<axum::http::HeaderValue>().ok())
                .collect::<Vec<_>>();
            tower_http::cors::AllowOrigin::list(parsed)
        }
        None => {
            // Safe-local mirror fallback.
            tower_http::cors::AllowOrigin::predicate(|origin: &axum::http::HeaderValue, _| {
                origin
                    .to_str()
                    .map(|s| is_safe_local_origin(s))
                    .unwrap_or(false)
            })
        }
    };

    CorsLayer::new()
        .allow_origin(allow_origin)
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
            axum::http::Method::PATCH,
        ])
        .allow_headers([
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            axum::http::header::ACCEPT,
            axum::http::header::ORIGIN,
            axum::http::header::HeaderName::from_static("x-requested-with"),
            axum::http::header::RANGE,
            // Every header the app sets must be listed, or a cross-origin client (the desktop
            // app's tauri://localhost page) has the request refused before it is sent. Chat
            // uploads send each chunk with x-upload-token; Lore saves send If-Match.
            axum::http::header::HeaderName::from_static(UPLOAD_TOKEN_HEADER),
            axum::http::header::HeaderName::from_static(crate::device_proof::DEVICE_PROOF_HEADER),
            // The proof of a password typed again. Without it the desktop app cannot save any
            // setting that asks for the owner's password.
            axum::http::header::HeaderName::from_static(crate::auth_extractor::STEPUP_HEADER),
            axum::http::header::IF_MATCH,
            axum::http::header::IF_NONE_MATCH,
        ])
        .expose_headers([
            axum::http::header::CONTENT_RANGE,
            axum::http::header::ACCEPT_RANGES,
            // Read by the app: Lore's conflict checks and download names.
            axum::http::header::ETAG,
            axum::http::header::CONTENT_DISPOSITION,
        ])
        .allow_credentials(true)
}

/// Returns true for origins that are safe to mirror on an unconfigured server:
/// localhost, 127.0.0.1, and Tailscale 100.x.x.x (CGNAT range).
fn is_safe_local_origin(origin: &str) -> bool {
    // Parse "scheme://host[:port]" — only inspect the host.
    let host_port = match origin.split_once("://") {
        Some((_, rest)) => rest.split('/').next().unwrap_or(rest),
        None => origin.split('/').next().unwrap_or(origin),
    };
    // Extract the host portion. IPv6 addresses are bracketed: [::1]:8080.
    let host = if host_port.starts_with('[') {
        // Take everything between '[' and the first ']'.
        host_port
            .split(']')
            .next()
            .and_then(|s| s.strip_prefix('['))
            .unwrap_or(host_port)
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };

    if host == "localhost"
        || host == "tauri.localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "0.0.0.0"
    {
        return true;
    }
    // Tailscale IPv4 CGNAT range: 100.64.0.0/10.
    if let Ok(octets) = host.parse::<std::net::Ipv4Addr>() {
        let [a, b, _, _] = octets.octets();
        if a == 100 && b >= 64 && b <= 127 {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod request_log_tests {
    use super::{get, log_what_failed, Arc, Body, Request, Router, StatusCode};
    use std::sync::Mutex;
    use tower::ServiceExt;

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn only_a_request_that_failed_is_in_the_log_and_without_its_key() {
        let log = Log::default();
        let writer = log.clone();
        let listens = tracing_subscriber::fmt().with_max_level(tracing::Level::DEBUG).with_ansi(false).with_writer(move || writer.clone());
        let _here = tracing::subscriber::set_default(listens.finish());
        let app = Router::new()
            .route("/fine", get(|| async { "" }))
            .route("/broken", get(|| async { StatusCode::BAD_GATEWAY }))
            .layer(axum::middleware::from_fn(log_what_failed));
        for address in ["/fine?lk=secret", "/broken?lk=secret", "/none"] {
            app.clone().oneshot(Request::builder().uri(address).body(Body::empty()).unwrap()).await.unwrap();
        }
        let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        assert_eq!(log.lines().count(), 1, "{log}");
        assert!(log.contains("GET /broken was answered with 502 Bad Gateway after ") && !log.contains("secret"), "{log}");
    }
}

#[cfg(test)]
mod cors_tests {
    use super::is_safe_local_origin;

    /// The desktop app's page is another origin, so the webview asks first. A header the app
    /// sends that is missing here makes the webview drop the request unsent: chat uploads made
    /// an empty file on the server and failed with "Failed to upload files".
    #[tokio::test]
    async fn the_desktop_app_may_send_the_headers_uploads_and_lore_use() {
        use tower::{Service, ServiceExt};
        let mut service = tower::ServiceBuilder::new()
            .layer(super::build_cors_layer())
            .service_fn(|_req: axum::http::Request<axum::body::Body>| async {
                Ok::<_, std::convert::Infallible>(axum::http::Response::new(axum::body::Body::empty()))
            });
        let request = axum::http::Request::builder()
            .method("OPTIONS")
            .uri("/api/upload/resumable/chunk?uploadId=x&offset=0")
            .header("origin", "tauri://localhost")
            .header("access-control-request-method", "PUT")
            .header("access-control-request-headers", "authorization,x-upload-token,if-match,x-stepup-token")
            .body(axum::body::Body::empty())
            .unwrap();
        let response = service.ready().await.unwrap().call(request).await.unwrap();
        let allowed = response.headers().get("access-control-allow-headers").unwrap().to_str().unwrap().to_ascii_lowercase();
        for header in ["authorization", "x-upload-token", "if-match", "if-none-match", "range", "x-stepup-token"] {
            assert!(allowed.split(',').any(|h| h.trim() == header), "{header} missing from {allowed}");
        }
        assert_eq!(response.headers().get("access-control-allow-origin").unwrap(), "tauri://localhost");
    }

    #[test]
    fn native_webview_origins_are_exact_matches() {
        assert!(is_safe_local_origin("tauri://localhost"));
        assert!(is_safe_local_origin("http://tauri.localhost"));
        assert!(is_safe_local_origin("https://tauri.localhost"));
        assert!(!is_safe_local_origin(
            "https://tauri.localhost.attacker.example"
        ));
    }

    #[test]
    fn accept_localhost() {
        assert!(is_safe_local_origin("http://localhost"));
        assert!(is_safe_local_origin("https://localhost"));
    }

    #[test]
    fn accept_localhost_with_port() {
        assert!(is_safe_local_origin("http://localhost:3000"));
        assert!(is_safe_local_origin("https://localhost:5173"));
    }

    #[test]
    fn accept_ipv4_loopback() {
        assert!(is_safe_local_origin("http://127.0.0.1"));
        assert!(is_safe_local_origin("http://127.0.0.1:3000"));
        assert!(is_safe_local_origin("https://127.0.0.1:5173"));
    }

    #[test]
    fn accept_ipv6_loopback() {
        assert!(is_safe_local_origin("http://[::1]"));
        assert!(is_safe_local_origin("http://[::1]:8080"));
        assert!(is_safe_local_origin("https://[::1]:443"));
    }

    #[test]
    fn accept_tailscale_cgnat() {
        assert!(is_safe_local_origin("http://100.64.0.1"));
        assert!(is_safe_local_origin("http://100.100.100.100:8080"));
        assert!(is_safe_local_origin("https://100.127.255.255:443"));
    }

    #[test]
    fn reject_localhost_subdomain_attack() {
        // origin.starts_with("https://localhost") would incorrectly accept this
        assert!(!is_safe_local_origin("https://localhost.evil.com"));
        assert!(!is_safe_local_origin("http://localhost.evil.com:3000"));
    }

    #[test]
    fn reject_external_origins() {
        assert!(!is_safe_local_origin("https://example.com"));
        assert!(!is_safe_local_origin("https://evil.com:3000"));
        assert!(!is_safe_local_origin("http://192.168.1.1"));
    }

    #[test]
    fn reject_1x_public_tailscale() {
        // 100.128.x.x is outside the 100.64.0.0/10 CGNAT range
        assert!(!is_safe_local_origin("http://100.128.0.1"));
        assert!(!is_safe_local_origin("http://100.63.255.255"));
    }

    #[test]
    fn accept_plain_no_scheme() {
        // Some clients send Origin without scheme
        assert!(is_safe_local_origin("localhost"));
        assert!(is_safe_local_origin("127.0.0.1"));
    }
}

/// What an AI app calls: OAuth discovery, registration, tokens, and MCP itself.
/// Not under `/api`, so not in `docs/audits/authz-routes.json`; the refusals are
/// covered by `tests/ai_connections_contract.rs`.
fn ai_app_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    use crate::api::ai_connect as ai;
    use axum::routing::post;
    Router::new()
        .route("/.well-known/oauth-protected-resource/mcp/{id}", get(ai::resource_metadata))
        .route("/.well-known/oauth-authorization-server/mcp/{id}", get(ai::server_metadata))
        .route("/mcp/{id}", post(ai::mcp))
        .route("/mcp/{id}/register", post(ai::register))
        .route("/mcp/{id}/token", post(ai::token))
        .route("/mcp/{id}/revoke", post(ai::revoke))
        .layer(axum::middleware::map_response(ai::no_store))
        .layer(axum::extract::DefaultBodyLimit::max(ai::MAX_BODY))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::instance_operations::body_steps_aside))
        .with_state(state)
}

/// Health check endpoint
async fn health_check(
    axum::extract::State(state): axum::extract::State<std::sync::Arc<crate::state::AppState>>,
) -> impl IntoResponse {
    let healthy = state.wdb.is_healthy();
    (
        if healthy {
            axum::http::StatusCode::OK
        } else {
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        },
        Json(serde_json::json!({
            "status": if healthy { "ok" } else { "degraded" },
            "service": "wabi-server",
            "role": "authority",
            "version": env!("CARGO_PKG_VERSION"),
            "timestamp": chrono::Utc::now().to_rfc3339()
        })),
    )
}

/// Liveness probe — process is up and can respond.
async fn liveness_check() -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "service": "wabi-server",
    }))
}

/// Readiness probe — engine is answering. Cheap projection read.
async fn readiness_check(
    axum::extract::State(state): axum::extract::State<std::sync::Arc<crate::state::AppState>>,
) -> axum::response::Response {
    if !state.wdb.is_healthy() {
        return (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "status": "degraded", "engine": "not_ready" })),
        )
            .into_response();
    }
    match state.wdb.list_users().await {
        Ok(_) => (
            axum::http::StatusCode::OK,
            Json(serde_json::json!({ "status": "ok", "engine": "ready" })),
        )
            .into_response(),
        // Anybody may ask this: the text of the error names files and stays in
        // the log and at the operator door (`/api/operator/status`).
        Err(error) => {
            static SAID: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
            let now = chrono::Utc::now().timestamp();
            if now - SAID.swap(now, std::sync::atomic::Ordering::Relaxed) >= 60 {
                tracing::error!(%error, "the server is not ready: its database cannot be read");
            }
            (
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({ "status": "degraded", "engine": "not_ready" })),
            )
                .into_response()
        }
    }
}

/// Who may read `/metrics`. Resolved once from the environment when the
/// router is built (see docs/deployment/INSTALL.md).
#[derive(Clone)]
struct MetricsAccess {
    /// `WABI_METRICS_PUBLIC` is `1`/`true`/`yes`: no authentication at all.
    public: bool,
    /// `WABI_METRICS_TOKEN`: a scrape secret accepted as
    /// `Authorization: Bearer <token>`. Only opens `/metrics`.
    scrape_token: Option<String>,
}

impl MetricsAccess {
    fn from_env() -> Self {
        let public = std::env::var("WABI_METRICS_PUBLIC")
            .ok()
            .map(|v| v.trim().to_ascii_lowercase())
            .is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes"));
        let scrape_token = std::env::var("WABI_METRICS_TOKEN")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        if public {
            tracing::warn!(
                "WABI_METRICS_PUBLIC is set: /metrics is served without authentication. \
                 Unset it, or use WABI_METRICS_TOKEN, if this server is reachable from the internet."
            );
        }
        crate::secret_compare::warn_if_short("WABI_METRICS_TOKEN", scrape_token.as_deref().unwrap_or(""));
        Self { public, scrape_token }
    }

    fn token_matches(&self, headers: &HeaderMap) -> bool {
        let Some(expected) = self.scrape_token.as_deref() else { return false };
        let Some(provided) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
        else {
            return false;
        };
        crate::secret_compare::same_secret(expected, provided)
    }
}

/// Prometheus metrics endpoint. Reads from the global static state.
///
/// Admin-only (the same `admin_auth` check the `/api/admin` routes use), or a
/// matching `WABI_METRICS_TOKEN`, unless `WABI_METRICS_PUBLIC` opened it.
async fn metrics_handler(
    State(state): State<Arc<AppState>>,
    axum::Extension(access): axum::Extension<MetricsAccess>,
    headers: HeaderMap,
) -> axum::response::Response {
    if !access.public && !access.token_matches(&headers) {
        if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await {
            return resp;
        }
    }
    let body = crate::metrics::render_prometheus();
    (
        axum::http::StatusCode::OK,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )],
        body,
    )
        .into_response()
}

/// Middleware: count each request and record its latency. Cheap atomic ops.
async fn metrics_middleware(
    request: axum::http::Request<axum::body::Body>,
    next: axum::middleware::Next,
) -> axum::response::Response {
    crate::metrics::MetricsState::record_request();
    let start = std::time::Instant::now();
    let response = next.run(request).await;
    crate::metrics::MetricsState::record_latency_ms(start.elapsed().as_millis() as u64);
    response
}

/// Escape admin-entered strings before they are placed into HTML attributes.
pub(crate) fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Strict hex-color guard for theme-color injection (CSS-injection defense).
/// Accepts `#RGB` through `#RRGGBBAA`; rejects anything else.
fn is_hex_color(s: &str) -> bool {
    let hex = s.strip_prefix('#').unwrap_or("");
    (3..=8).contains(&hex.len()) && hex.chars().all(|c| c.is_ascii_hexdigit())
}

/// Swap the content of the `data-wabi-theme-color` meta for `accent`, whatever
/// default the frontend shell ships, so a palette change in app.html cannot
/// silently stop operator branding. Leaves the shell untouched when the marker
/// is missing or the attribute is not a plain quoted value.
fn replace_theme_color(html: &str, accent: &str) -> String {
    const MARKER: &str = "\" data-wabi-theme-color";
    const CONTENT: &str = "content=\"";
    let Some(end) = html.find(MARKER) else {
        return html.to_string();
    };
    let Some(start) = html[..end].rfind(CONTENT) else {
        return html.to_string();
    };
    let value_start = start + CONTENT.len();
    if html[value_start..end].contains(['"', '<', '>']) {
        return html.to_string();
    }
    let mut out = String::with_capacity(html.len() + accent.len());
    out.push_str(&html[..value_start]);
    out.push_str(accent);
    out.push_str(&html[end..]);
    out
}

#[cfg(test)]
mod theme_color_tests {
    use super::replace_theme_color;

    #[test]
    fn replaces_whatever_default_the_shell_ships() {
        let html = r##"<meta name="theme-color" content="#101315" data-wabi-theme-color />"##;
        assert_eq!(
            replace_theme_color(html, "#ff0055"),
            r##"<meta name="theme-color" content="#ff0055" data-wabi-theme-color />"##
        );
        let old = r##"<meta name="theme-color" content="#0D1024" data-wabi-theme-color />"##;
        assert!(replace_theme_color(old, "#abc").contains(r##"content="#abc" data-wabi-theme-color"##));
    }

    #[test]
    fn leaves_the_shell_alone_without_a_clean_marker() {
        let missing = r##"<meta name="theme-color" content="#101315" />"##;
        assert_eq!(replace_theme_color(missing, "#ff0055"), missing);
        let spans_tags = r##"<a content="x"><b" data-wabi-theme-color"##;
        assert_eq!(replace_theme_color(spans_tags, "#ff0055"), spans_tags);
    }
}

/// Compose index.html with server-injected brand tokens so first paint is
/// branded with zero extra requests (Phase 1 boot optimization). Cached
/// against the already-read policy value. A separate mtime read can race an
/// atomic publication and cache old branding under the new file's timestamp.
///
/// Fail-open by design: a missing token (stale embedded build) or unreadable
/// policy serves the raw embedded shell with default Wabi branding.
///
/// The title, icon and colour of the opening page stay Wabi's. The lines other apps read (`link_preview`)
/// depend on the address that was asked for, so they are written for each request and never kept.
async fn composed_index_html(state: &Arc<AppState>, leads_to: LeadsTo, headers: &HeaderMap) -> String {
    use std::sync::atomic::{AtomicBool, Ordering};
    static TOKEN_WARNED: AtomicBool = AtomicBool::new(false);

    let policy = crate::api::public::load_frontend_metadata_policy(&state.config.data_dir);
    let brand_json = crate::api::public::build_boot_brand_json(&policy);
    let has_custom_brand = brand_json.is_some();
    let name = policy.get("displayName").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    let answer = |opening: &Option<String>, body: &String| {
        let page = opening.as_ref().filter(|_| leads_to == LeadsTo::Opening).unwrap_or(body);
        link_preview::write_into(page, leads_to, name.as_deref(), headers)
    };

    // Fast path: unchanged policy → reuse the composed body.
    {
        let cached = state.composed_index.read().await;
        if let Some(cache) = cached.as_ref() {
            if cache.policy == policy && cache.has_custom_brand == has_custom_brand {
                return answer(&cache.opening, &cache.body);
            }
        }
    }

    let raw = match StaticAssets::get("index.html") {
        Some(content) => String::from_utf8_lossy(&content.data).into_owned(),
        None => return String::new(),
    };

    let mut html = raw;
    if let Some(path) = &state.community_path {
        html = html.replacen("/*__WABI_PLACE__*/null", &format!("\"{path}\""), 1);
    }
    let mut opening = None;
    if let Some(brand_json) = brand_json {
        const TOKEN: &str = "/*__WABI_SERVER_BRAND__*/null";
        if html.contains(TOKEN) {
            html = html.replacen(TOKEN, &format!(" {}", brand_json), 1);
        } else if !TOKEN_WARNED.swap(true, Ordering::Relaxed) {
            tracing::warn!(
                "boot-brand token missing from embedded index.html (stale frontend build?) — serving unbranded"
            );
        }

        opening = state.community_path.is_some().then(|| html.clone());

        let icon = policy
            .get("iconUrl")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let accent = policy
            .get("accentColor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        if let Some(name) = &name {
            html = html.replace(
                "<title data-wabi-brand-title>Wabi</title>",
                &format!("<title>{}</title>", html_escape(name)),
            );
        }
        if let Some(icon) = icon {
            html = html.replace(
                "href=\"/favicon.png\" data-wabi-favicon",
                &format!("href=\"{}\" data-wabi-favicon", html_escape(icon)),
            );
        }
        if let Some(accent) = accent {
            // Reject anything that isn't a plain hex color — this string would
            // otherwise land inside an HTML attribute/CSS context.
            if is_hex_color(accent) {
                html = replace_theme_color(&html, accent);
            }
        }
    }

    let page = answer(&opening, &html);
    *state.composed_index.write().await = Some(ComposedIndexCache {
        policy,
        has_custom_brand,
        body: html,
        opening,
    });
    page
}

/// Where the build puts files whose name changes with their content.
const BUILD_FILES: &str = "_app/immutable/";

fn embedded_bytes(file: rust_embed::EmbeddedFile) -> Bytes {
    match file.data {
        std::borrow::Cow::Borrowed(bytes) => Bytes::from_static(bytes),
        std::borrow::Cow::Owned(bytes) => Bytes::from(bytes),
    }
}

/// Whether the browser takes Brotli: named, and not refused with `q=0`.
fn takes_brotli(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|entry| {
            let mut parts = entry.split(';').map(str::trim);
            parts.next().is_some_and(|name| name.eq_ignore_ascii_case("br"))
                && !parts.any(|part| {
                    part.to_ascii_lowercase()
                        .strip_prefix("q=")
                        .is_some_and(|quality| quality.trim().parse::<f32>().is_ok_and(|quality| quality <= 0.0))
                })
        })
}

/// The build compresses its own files once, as small as Brotli can (`frontend/scripts/build.mjs`).
/// The compression layer does it anew for each request, quickly and so a sixth larger; it still
/// serves browsers without Brotli and builds without these files.
fn compressed_build_file(path: &str, headers: &HeaderMap) -> Option<Bytes> {
    if !path.starts_with(BUILD_FILES) || !takes_brotli(headers) {
        return None;
    }
    StaticAssets::get(&format!("{path}.br")).map(embedded_bytes)
}

/// Build files are the same for everybody and only the app itself asks for them, so their answers
/// do not depend on the asking site. With `Vary: Origin` a browser could not use its own copy again:
/// it sends `Origin` for scripts and not for the offline copy.
async fn build_files_are_the_same_for_all(request: Request, next: axum::middleware::Next) -> Response {
    let build_file = request.uri().path().trim_start_matches('/').starts_with(BUILD_FILES);
    let mut response = next.run(request).await;
    if build_file && response.status() == StatusCode::OK {
        let headers = response.headers_mut();
        for name in [
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
        ] {
            headers.remove(name);
        }
        headers.insert(header::VARY, header::HeaderValue::from_static("accept-encoding"));
    }
    response
}

/// What every Wabi tells the browser, with or without a proxy in front: no guessing at the kind of a
/// file, and a page of this server stands in no frame of another site. Answers that say it themselves,
/// stricter, keep their own. `Caddyfile.example` sets more; then the browser follows the stricter one.
///
/// A refused file is left out. An app at another address would see a broken line instead of the
/// refusal; a playing video then tries again and again and never asks for a new link.
async fn browser_rules(request: Request, next: axum::middleware::Next) -> Response {
    let of_a_file = request.uri().path().starts_with("/uploads/");
    let mut response = next.run(request).await;
    let refused_file = of_a_file && !response.status().is_success();
    let headers = response.headers_mut();
    let page = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|kind| kind.trim_start().to_ascii_lowercase().starts_with("text/html"));
    let mut unless_said = |name: header::HeaderName, value: &'static str| {
        headers.entry(name).or_insert(header::HeaderValue::from_static(value));
    };
    if !refused_file {
        unless_said(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    }
    if page {
        unless_said(header::X_FRAME_OPTIONS, "SAMEORIGIN");
        unless_said(header::CONTENT_SECURITY_POLICY, "frame-ancestors 'self'; base-uri 'self'");
    }
    response
}

/// The page and the service worker are asked for at every start, and are mostly the ones the browser
/// has. It says which (`If-None-Match`), and then gets a line instead of the file. Weak, because a
/// proxy may compress the body.
fn unless_the_browser_has_it(headers: &HeaderMap, mut response: Response, body: &[u8]) -> Response {
    use sha2::{Digest, Sha256};
    let tag = format!("W/\"{}\"", hex::encode(&Sha256::digest(body)[..16]));
    let same = |sent: &str| {
        let bare = |tag: &str| tag.trim().trim_start_matches("W/").to_string();
        sent.split(',').any(|sent| bare(sent) == bare(&tag))
    };
    let has_it = headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(same);
    response
        .headers_mut()
        .insert(header::ETAG, tag.parse().expect("hexadecimal"));
    if has_it {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        *response.body_mut() = Body::empty();
        response.headers_mut().remove(header::CONTENT_LENGTH);
    }
    response
}

/// Serve static assets with SPA fallback
async fn serve_static(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    uri: axum::extract::OriginalUri,
    request_headers: HeaderMap,
) -> axum::response::Response {
    let path = uri.0.path().trim_start_matches('/');
    // The community's own address is as much its first page as "/": asked for at every start, and mostly
    // the one the browser has.
    let community = state
        .community_path
        .as_deref()
        .is_some_and(|home| uri.0.path().trim_end_matches('/').eq_ignore_ascii_case(home));
    let path = if path.is_empty() || community { "index.html" } else { path };

    // Cache policy: the SPA entry (index.html) must be revalidated on every
    // load so rapid redeploys never strand a client on a stale chunk graph.
    // sw.js must also revalidate — its freshness was previously saved only by
    // the `?v=` query trick — and an immutable-cached manifest.webmanifest
    // hides rebrands (name/icons) from installed PWAs for up to a year.
    // The program for a member's own computer (computer/) keeps its name when it changes.
    // Hashed immutable assets (_app/...) are safe to cache forever.
    let cache = if path == "index.html"
        || path == "sw.js"
        || path == "manifest.webmanifest"
        || path == "manifest.json"
        || path.ends_with("service-worker.js")
        || path.starts_with("computer/")
    {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };

    // `NAME.br` is another form of NAME, not a file of its own (see `compressed_build_file`).
    let asked_for = StaticAssets::get(path).filter(|_| !(path.starts_with(BUILD_FILES) && path.ends_with(".br")));
    match asked_for {
        Some(content) => {
            let mime = mime_guess::from_path(path).first_or_octet_stream();
            if let Some(small) = compressed_build_file(path, &request_headers) {
                return (
                    [
                        (CONTENT_TYPE, mime.as_ref()),
                        (CACHE_CONTROL, cache),
                        (header::CONTENT_ENCODING, "br"),
                        (header::VARY, "accept-encoding"),
                    ],
                    small,
                )
                    .into_response();
            }
            let body = if path == "index.html" {
                // `/` is the opening page where the community has an address of its own. With something behind
                // it (`/?invite=…`), it leads into the community. A bare `?` is nothing, as in app.html.
                let opening = state.community_path.is_some() && !community && uri.0.query().is_none_or(str::is_empty);
                let leads_to = if opening { LeadsTo::Opening } else { LeadsTo::Community };
                Bytes::from(composed_index_html(&state, leads_to, &request_headers).await)
            } else {
                embedded_bytes(content)
            };
            let mut response = (
                [(CONTENT_TYPE, mime.as_ref()), (CACHE_CONTROL, cache)],
                body.clone(),
            )
                .into_response();
            if path == "index.html" || path == "sw.js" {
                response = unless_the_browser_has_it(&request_headers, response, &body);
            }
            if path == "index.html" {
                // WS-6a: referrer policy on the SPA index.html response.
                response.headers_mut().insert(
                    axum::http::header::REFERRER_POLICY,
                    "no-referrer".parse().unwrap(),
                );
            }
            response
        }
        None => {
            // API paths that reach the static fallback are genuinely missing
            // routes. Return 404 JSON so the frontend's optional-endpoint
            // guards (isEndpointUnsupported) can degrade gracefully instead
            // of crashing on HTML.
            if path == "api" || path.starts_with("api/") {
                return (
                    StatusCode::NOT_FOUND,
                    [(CONTENT_TYPE, "application/json")],
                    axum::Json(serde_json::json!({ "error": "not_found" })),
                )
                    .into_response();
            }
            // A build file this binary does not hold is missing, not a page.
            // Answering with the shell and 200 let browsers and the service
            // worker keep an HTML page under a script's address, after which
            // that screen could never load there.
            if path == "_app" || path.starts_with("_app/") {
                return (
                    StatusCode::NOT_FOUND,
                    [(CONTENT_TYPE, "text/plain"), (CACHE_CONTROL, "no-store")],
                    "Not found",
                )
                    .into_response();
            }
            // SPA fallback — deep links (e.g. /channels/x) get the SAME
            // composed shell as "/", so branding never flickers on
            // non-root navigations.
            let leads_to = if path == "join" { LeadsTo::Invitation } else { LeadsTo::Community };
            let mut response = (
                [(CONTENT_TYPE, "text/html"), (CACHE_CONTROL, "no-cache")],
                composed_index_html(&state, leads_to, &request_headers).await,
            )
                .into_response();
            // The Allow page grants access with one press: no other site may
            // put it in a frame, and its address must not travel onward.
            // The app decodes its address, so `/%63onnect-ai` is the same page.
            if path.starts_with("connect-ai") || path.contains('%') {
                let headers = response.headers_mut();
                headers.insert(axum::http::header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
                headers.insert(axum::http::header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'".parse().unwrap());
                headers.insert(axum::http::header::REFERRER_POLICY, "no-referrer".parse().unwrap());
            }
            response
        }
    }
}

/// The main listener answers 403 to every `/api/operator` path, whatever the
/// peer and headers, before any route runs (owner's answer 44). The routes are
/// served by `build_operator_router` on the loopback-only operator door.
async fn refuse_operator_paths(request: Request, next: axum::middleware::Next) -> Response {
    let path = request.uri().path();
    if path == "/api/operator" || path.starts_with("/api/operator/") {
        return (
            StatusCode::FORBIDDEN,
            [(CACHE_CONTROL, "no-store, private")],
            axum::Json(serde_json::json!({
                "error": "Operator commands are served only on this machine's operator door; see the break-glass operator section of docs/SECURITY-MODEL.md"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

const MAX_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;
/// A shared document, sheet or presentation holds 12 MB, pictures included. Written as
/// text in JSON that is a third more.
const MAX_OFFICE_BODY_BYTES: usize = 17 * 1024 * 1024;

/// The routes that take work into a shared file: a new file, changes to one, a suggested wording.
fn office_work_route(method: &Method, path: &str) -> bool {
    matches!(
        (method, path),
        (
            &Method::POST,
            "/api/workspace/artifacts"
                | "/api/workspace/artifacts/{id}/sync"
                | "/api/workspace/artifacts/{id}/reviews"
        )
    )
}

/// Anybody can ask here, also without an account. Names and a password are short.
const MAX_SIGN_IN_BODY_BYTES: usize = 64 * 1024;

/// Raw file routes must accept JSON files under the file/transport budget.
/// Match registered route templates and methods, never attacker-selected paths.
fn raw_file_body_route(method: &Method, path: &str) -> bool {
    matches!(
        (method, path),
        (&Method::POST, "/api/blobs/upload")
            | (&Method::PUT, "/api/upload/resumable/chunk")
            | (&Method::POST, "/api/cad/dwg-to-dxf")
            | (&Method::PUT, "/api/addons/lore/repos/{channel_id}/files/{*path}")
            | (&Method::POST, "/api/addons/lore/recordings")
    )
}

fn json_content_type(headers: &HeaderMap) -> bool {
    // Keep this predicate identical to Axum's Json extractor, including MIME
    // parameters and application/*+json. Other content types cannot reach a
    // Json handler's buffering extractor.
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<mime_guess::Mime>().ok())
        .is_some_and(|mime| {
            mime.type_() == mime_guess::mime::APPLICATION
                && (mime.subtype() == mime_guess::mime::JSON
                    || mime.suffix() == Some(mime_guess::mime::JSON))
        })
}

async fn json_body_budget_middleware(
    mut request: Request,
    next: axum::middleware::Next,
) -> Response {
    let path = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str)
        .unwrap_or("");
    let method = request.method();
    // These routes have a small body contract regardless of Content-Type.
    let sign_in = method == Method::POST && (path.starts_with("/api/auth/") || path == "/api/invites/look");
    let small_route = sign_in
        || (method == Method::PUT && path == "/api/whiteboard/boards/{board_id}/document");
    let ordinary_json = path.starts_with("/api/")
        && !raw_file_body_route(method, path)
        && json_content_type(request.headers());
    if small_route || ordinary_json {
        let (most, refusal) = if sign_in {
            (MAX_SIGN_IN_BODY_BYTES, "Request body exceeds 64 KiB limit")
        } else if office_work_route(method, path) {
            (MAX_OFFICE_BODY_BYTES, "Request body exceeds 17 MiB limit")
        } else {
            (MAX_JSON_BODY_BYTES, "Request body exceeds 2 MiB limit")
        };
        if request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok()?.parse::<usize>().ok())
            .is_some_and(|length| length > most)
        {
            return (StatusCode::PAYLOAD_TOO_LARGE, refusal).into_response();
        }
        // Wrap now: a later route-local DefaultBodyLimit must not increase
        // this budget. The outer transport limit remains wrapped underneath,
        // so a smaller operator-configured ceiling still wins.
        request = request.map(|body| {
            // Axum's buffering rejection recognizes at most two axum::Error
            // wrappers. Flatten existing wrappers before making one fresh
            // Body, preserving the original limit or transport error and all
            // frames. A later route-local limit can add the second wrapper.
            Body::new(Limited::new(body, most).map_err(|mut error| {
                loop {
                    match error.downcast::<axum::Error>() {
                        Ok(inner) => error = inner.into_inner(),
                        Err(original) => break original,
                    }
                }
            }))
        });
        // The budget is already enforced by the wrapped body. A later
        // route-local lower extractor limit can still add its own wrapper.
        DefaultBodyLimit::disable().apply(&mut request);
    }
    next.run(request).await
}

/// Rate limiting (configurable via env, default: 10 req/s, burst 20).
fn rate_limit_state_from_env() -> crate::rate_limit::RateLimitState {
    let rate_limit_rps = std::env::var("WABI_RATE_LIMIT_RPS")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(10);
    let rate_limit_burst = std::env::var("WABI_RATE_LIMIT_BURST")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(20);
    crate::rate_limit::RateLimitState::new(rate_limit_rps, rate_limit_burst)
        .with_shared_pages(rate_limit_rps.saturating_mul(20), rate_limit_burst.saturating_mul(20))
        .with_trusted_proxies()
}

/// New live connections of one address. Far more than people need who all come
/// back at once behind one address after a restart: their apps try again.
/// The second is for all people behind a proxy that `WABI_TRUSTED_PROXIES` does not name.
fn live_connection_limit(state: &AppState) -> (crate::rate_limit::RateLimitState, crate::rate_limit::RateLimitState) {
    let limit = |a_second, at_once| crate::rate_limit::RateLimitState::new(a_second, at_once).with_trusted_proxies().with_private_access(&state.tailcat);
    (limit(20, 200), limit(200, 2000))
}

/// The `/api` request timeout (`WABI_HTTP_TIMEOUT_SECS`, default 30).
pub(crate) fn api_time_limit() -> Duration {
    Duration::from_secs(
        std::env::var("WABI_HTTP_TIMEOUT_SECS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(30),
    )
}

fn api_timeout_layer() -> TimeoutLayer {
    TimeoutLayer::new(api_time_limit())
}

/// The time one `/api` request has. It moves on while a file arrives
/// (`signed_in_body_middleware`): a large file on a slow line is no request
/// that hangs. Everything else keeps the time it began with.
#[derive(Clone)]
pub(crate) struct TimeLimit {
    pub(crate) step: Duration,
    ends: Arc<std::sync::Mutex<tokio::time::Instant>>,
    over: Arc<std::sync::atomic::AtomicBool>,
}

impl TimeLimit {
    /// An upload has to bring this much in every `step`.
    pub(crate) const PACE: usize = 256 * 1024;

    pub(crate) fn start(step: Duration) -> Self {
        Self { step, ends: Arc::new(std::sync::Mutex::new(tokio::time::Instant::now() + step)), over: Arc::default() }
    }
    pub(crate) fn ends(&self) -> tokio::time::Instant {
        *self.ends.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// At least this long from now.
    pub(crate) fn give(&self, time: Duration) {
        let mut ends = self.ends.lock().unwrap_or_else(|e| e.into_inner());
        *ends = (*ends).max(tokio::time::Instant::now() + time);
    }
    /// The body was ended because the time is over. That is what the answer says then, also
    /// when the handler, which only sees a file that broke off, is first.
    pub(crate) fn is_over(&self) {
        self.over.store(true, std::sync::atomic::Ordering::Release);
    }
    async fn passed(&self) {
        while tokio::time::Instant::now() < self.ends() {
            tokio::time::sleep_until(self.ends()).await;
        }
    }
}

async fn api_time_limit_middleware(
    State(step): State<Duration>,
    mut request: Request,
    next: axum::middleware::Next,
) -> Response {
    let limit = TimeLimit::start(step);
    request.extensions_mut().insert(limit.clone());
    tokio::select! {
        response = next.run(request) => if limit.over.load(std::sync::atomic::Ordering::Acquire) {
            StatusCode::REQUEST_TIMEOUT.into_response()
        } else {
            response
        },
        () = limit.passed() => StatusCode::REQUEST_TIMEOUT.into_response(),
    }
}

/// Whether the body is a file, a form with one, or as large as one: pictures in a shared presentation.
pub(crate) fn carries_a_file(request: &Request) -> bool {
    let raw = request.extensions().get::<MatchedPath>()
        .is_some_and(|path| raw_file_body_route(request.method(), path.as_str()));
    let large_work = request.extensions().get::<MatchedPath>()
        .is_some_and(|path| office_work_route(request.method(), path.as_str()))
        && request.headers().get(header::CONTENT_LENGTH).and_then(|value| value.to_str().ok()?.parse::<usize>().ok())
            .is_some_and(|length| length > TimeLimit::PACE);
    raw || large_work || request.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.trim_start().to_ascii_lowercase().starts_with("multipart/form-data"))
}

/// The operator door's request timeout: a fixed 30 seconds (owner's answer
/// 44). It never reads the environment, so `WABI_HTTP_TIMEOUT_SECS`, which
/// still sets the main listener's `/api` timeout, cannot make the break-glass
/// commands fail.
pub fn operator_door_timeout() -> Duration {
    Duration::from_secs(30)
}

/// Cuts an operator door request off after [`operator_door_timeout`] and says
/// so in plain words. The command may already be partly done.
pub async fn operator_door_timeout_middleware(
    request: Request,
    next: axum::middleware::Next,
) -> Response {
    match tokio::time::timeout(operator_door_timeout(), next.run(request)).await {
        Ok(response) => response,
        Err(_) => (
            StatusCode::REQUEST_TIMEOUT,
            axum::Json(serde_json::json!({
                "error": "The operator command did not finish within 30 seconds. Check the server log before trying again; part of it may already have been done."
            })),
        )
            .into_response(),
    }
}

/// Build the full application router. Extracted from `main()` so tests can
/// reach the fallback (`serve_static`).
pub fn build_app_router(state: Arc<AppState>) -> Router {
    let max_body_bytes = state
        .config
        .max_body_size
        .unwrap_or(50 * 1024 * 1024 * 1024);

    let rate_limit_state = rate_limit_state_from_env().with_device_proofs(&state.config.jwt_secret).with_private_access(&state.tailcat);

    Router::new()
        // Health checks (no rate limit)
        .route("/health", get(health_check))
        // Liveness probe — process is up
        .route("/livez", get(liveness_check))
        // Readiness probe — engine is answering
        .route("/readyz", get(readiness_check))
        // Prometheus metrics: admin or WABI_METRICS_TOKEN; open to everyone
        // only when WABI_METRICS_PUBLIC=1 (warned at startup).
        .route(
            "/metrics",
            get(metrics_handler).layer(axum::Extension(MetricsAccess::from_env())),
        )
        // API routes — timeout + metrics scoped to /api so downloads from
        // /uploads and the static SPA fallback are NOT cut by the timeout.
        .nest(
            "/api",
            crate::api::routes::create_api_router(state.clone())
                .layer(axum::middleware::from_fn(metrics_middleware))
                .layer(axum::middleware::from_fn_with_state(api_time_limit(), api_time_limit_middleware)),
        )
        // AI connections: 404 until the owner makes one.
        .merge(ai_app_routes(state.clone()).layer(api_timeout_layer()))
        // WebSocket endpoint (plain WS, kept for future use)
        .nest("/ws", crate::websocket::ws_router(state.clone()))
        // Uploaded media files
        .route("/uploads/{filename}", get(serve_upload).head(head_upload))
        // Static assets (SPA fallback)
        .fallback(serve_static)
        // Middleware
        .layer(axum::middleware::from_fn_with_state(
            rate_limit_state,
            crate::rate_limit::rate_limit_middleware,
        ))
        // Socket.IO layer (must be added before the router is finalised)
        .layer(crate::socketio::create_socket_layer(state.clone()))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::socketio::live_requests))
        .layer(axum::middleware::from_fn_with_state(
            live_connection_limit(&state),
            crate::rate_limit::live_connection_middleware,
        ))
        // A live-connection request whose bytes do not come holds up no backup.
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::instance_operations::live_body_steps_aside))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::instance_operations::middleware))
        // Checkpoint control must remain outside operation admission: it drains
        // that gate, and status must remain reachable while it owns the pause.
        .merge(crate::checkpoint_jobs::routes())
        // Owner's answer 44: break-glass and checkpoint commands are served
        // only on the local operator door, never on this listener.
        .layer(axum::middleware::from_fn(refuse_operator_paths))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::address_block::middleware))
        .layer(axum::middleware::from_fn(json_body_budget_middleware))
        // Also bound direct Body readers (including Socket.IO polling), not
        // only Axum's buffering extractors. Unknown-length bodies stay streamed
        // and fail when the configured total is crossed. Keep CORS outside so
        // allowed browser origins can read declared-overflow responses.
        .layer(RequestBodyLimitLayer::new(max_body_bytes))
        .layer(build_cors_layer())
        .layer(axum::middleware::from_fn(build_files_are_the_same_for_all))
        .layer(axum::middleware::from_fn(browser_rules))
        // Answers and files are packed while they go out. With gzip: Brotli makes them hardly
        // smaller at this speed and holds several MB for each until the last byte is taken. The
        // build's own files are there in Brotli already (`embedded_immutable_asset`).
        .layer(CompressionLayer::new().no_br())
        .layer(axum::middleware::from_fn(log_what_failed))
        .layer(DefaultBodyLimit::max(max_body_bytes))
        .with_state(state)
}

/// The operator door (owner's answer 44): the break-glass and checkpoint
/// routes alone, for the second listener startup binds to 127.0.0.1 only when
/// `WABI_OPERATOR_SECRET` is set. No app, community API, Socket.IO, uploads or
/// CORS; any other path is 404. `operator_auth` still guards every route.
pub fn build_operator_router(state: Arc<AppState>) -> Router {
    let max_body_bytes = state
        .config
        .max_body_size
        .unwrap_or(50 * 1024 * 1024 * 1024);
    Router::new()
        .nest(
            "/api/operator",
            crate::api::operator::routes(state.clone())
                .layer(axum::middleware::from_fn(operator_door_timeout_middleware)),
        )
        // No rate limit here: every caller of the door is 127.0.0.1, so a
        // throttle cannot tell the operator from a guesser and would let any
        // local program turn the operator away. What protects the door is a
        // long random secret, and a weak one is warned about at startup.
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::instance_operations::middleware))
        // Checkpoint control must remain outside operation admission: it drains
        // that gate, and status must remain reachable while it owns the pause.
        .merge(crate::checkpoint_jobs::routes())
        .fallback(operator_door_fallback)
        .layer(axum::middleware::from_fn(json_body_budget_middleware))
        .layer(RequestBodyLimitLayer::new(max_body_bytes))
        .layer(axum::middleware::from_fn(log_what_failed))
        .layer(DefaultBodyLimit::max(max_body_bytes))
        .with_state(state)
}

/// Any path the operator door does not serve.
async fn operator_door_fallback() -> axum::response::Response {
    use axum::response::IntoResponse;
    (
        axum::http::StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({
            "error": "This port serves only the operator commands under /api/operator."
        })),
    )
        .into_response()
}
