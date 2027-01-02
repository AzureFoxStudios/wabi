//! Boot brand injection contract (Phase 1 boot optimization):
//! - the server stamps its identity (name/icon/accent) into the embedded
//!   index.html so first paint is branded with zero extra requests
//! - both index paths are branded: the direct hit AND the SPA-fallback used
//!   for deep links (e.g. /channels/x)
//! - sw.js and manifest.webmanifest must revalidate (`no-cache`), never
//!   immutable-cache — an immutable manifest hides rebrands from PWAs
//! - admin-entered strings are escaped / rejected, never injected raw
//! - composition re-runs when policy content changes, even at the same mtime

use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

use wabi_server::app_router::build_app_router;
use wabi_server::config::{LoreAddonConfig, ServerConfig, ServerRole};
use wabi_server::state::AppState;

const BRAND_TOKEN: &str = "/*__WABI_SERVER_BRAND__*/null";

fn test_config(data_dir: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: data_dir.to_string_lossy().into_owned(),
        uploads_dir: data_dir.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "test-jwt-secret".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "node-test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data_dir.join("blacklist.txt").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig {
            enabled: false,
            mode: "sidecar".into(),
            server_url: "lore://localhost:10000".into(),
            binary_path: "lore".into(),
            data_dir: "/var/wabi/lore".into(),
            default_blob_max_size_mb: 1024,
            auto_create_repos: true,
            recordings_channel_name: None,
        },
    }
}

/// Production serves through `into_make_service_with_connect_info`, which
/// injects `ConnectInfo<SocketAddr>` per request; `oneshot` does not, so the
/// test harness emulates it.
async fn add_connect_info(
    mut req: Request<Body>,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let addr: std::net::SocketAddr = "127.0.0.1:11111".parse().unwrap();
    req.extensions_mut().insert(axum::extract::connect_info::ConnectInfo(addr));
    next.run(req).await
}

async fn fresh_server(data_dir: &Path) -> axum::Router {
    server_with_community_at(data_dir, None).await
}

async fn server_with_community_at(data_dir: &Path, path: Option<&str>) -> axum::Router {
    let mut state = AppState::new(test_config(data_dir)).await.unwrap();
    state.community_path = path.map(str::to_owned);
    build_app_router(Arc::new(state)).layer(axum::middleware::from_fn(add_connect_info))
}

fn write_policies(data_dir: &Path, frontend_app_metadata: serde_json::Value) {
    let doc = serde_json::json!({ "frontend_app_metadata": frontend_app_metadata });
    std::fs::write(
        data_dir.join("admin_policies.json"),
        serde_json::to_string(&doc).unwrap(),
    )
    .unwrap();
}

async fn get(app: &axum::Router, path: &str) -> (StatusCode, axum::http::HeaderMap, String) {

    let response = app
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, headers, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn injects_brand_into_index_and_deep_links() {
    let tmp = tempfile::TempDir::new().unwrap();
    write_policies(
        tmp.path(),
        serde_json::json!({
            "displayName": "Fort Night",
            "iconUrl": "/uploads/x.png",
            "accentColor": "#ff0055"
        }),
    );
    let app = fresh_server(tmp.path()).await;

    for path in ["/", "/channels/abc"] {
        let (status, headers, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::OK, "GET {path}");
        assert!(
            body.contains(r#""brandName":"Fort Night""#),
            "{path}: injected brand JSON missing"
        );
        assert!(body.contains("<title>Fort Night</title>"), "{path}: title");
        assert!(
            body.contains(r#"href="/uploads/x.png" data-wabi-favicon"#),
            "{path}: favicon"
        );
        assert!(
            body.contains(r##"content="#ff0055" data-wabi-theme-color"##),
            "{path}: theme-color"
        );
        assert_eq!(
            headers
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-cache"),
            "{path}: index must revalidate"
        );
    }
}

#[tokio::test]
async fn stock_server_serves_untouched_shell() {
    let tmp = tempfile::TempDir::new().unwrap();
    let app = fresh_server(tmp.path()).await;

    let (status, _headers, body) = get(&app, "/").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body.contains(BRAND_TOKEN),
        "un-replaced token must survive when no brand is configured"
    );
    assert!(
        body.contains("<title data-wabi-brand-title>Wabi</title>"),
        "default title marker must survive"
    );
}

#[tokio::test]
async fn sw_and_manifest_revalidate() {
    let tmp = tempfile::TempDir::new().unwrap();
    let app = fresh_server(tmp.path()).await;

    for path in ["/sw.js", "/manifest.webmanifest", "/computer/connect.mjs", "/computer/wabi-t3.mjs", "/computer/dispatch.mjs", "/computer/chats.mjs", "/computer/words.mjs"] {
        let (status, headers, _body) = get(&app, path).await;
        assert_eq!(status, StatusCode::OK, "GET {path}");
        assert_eq!(
            headers.get("cache-control").and_then(|v| v.to_str().ok()),
            Some("no-cache"),
            "{path} must not be immutable-cached"
        );
    }
}

#[tokio::test]
async fn rejects_non_hex_accent() {
    let tmp = tempfile::TempDir::new().unwrap();
    write_policies(
        tmp.path(),
        serde_json::json!({
            "displayName": "Evil Corp",
            "accentColor": "red; url(javascript:1)"
        }),
    );
    let app = fresh_server(tmp.path()).await;

    let (_status, _headers, body) = get(&app, "/").await;
    assert!(
        !body.contains(r#"content="red; url(javascript:1)""#),
        "non-hex accent must never reach the theme-color attribute"
    );
    assert!(
        body.contains(r##"content="#101315" data-wabi-theme-color"##),
        "theme-color must stay at its default when the accent is rejected"
    );
}

#[tokio::test]
async fn brand_json_cannot_break_out_of_script() {
    let tmp = tempfile::TempDir::new().unwrap();
    let payload = "</script><img src=x onerror=alert(1)>";
    write_policies(
        tmp.path(),
        serde_json::json!({ "displayName": payload }),
    );
    let app = fresh_server(tmp.path()).await;

    let (_status, _headers, body) = get(&app, "/").await;
    // The raw payload must not survive anywhere: title is HTML-escaped and
    // the JSON is \u-escaped, so `</script>` can never terminate early.
    assert!(!body.contains(payload), "raw </script> breakout must be neutralized");
    assert!(body.contains("<title>&lt;/script&gt;"), "title must be HTML-escaped");
    assert!(
        body.contains(r##"\u003c/script"##),
        "brand JSON must escape < for inline-script safety"
    );
}

#[tokio::test]
async fn recomposes_when_policy_changes() {
    let tmp = tempfile::TempDir::new().unwrap();
    write_policies(
        tmp.path(),
        serde_json::json!({ "displayName": "Before" }),
    );
    let app = fresh_server(tmp.path()).await;

    let (_, _, body) = get(&app, "/").await;
    assert!(body.contains(r#""brandName":"Before""#));

    // Content, not a filesystem timestamp, determines the cached branding.
    write_policies(tmp.path(), serde_json::json!({ "displayName": "After" }));

    let (_, _, body) = get(&app, "/").await;
    assert!(
        body.contains(r#""brandName":"After""#),
        "composition must refresh after admin_policies.json changes"
    );
}

#[tokio::test]
async fn publication_with_unchanged_mtime_cannot_pin_stale_branding() {
    let tmp = tempfile::TempDir::new().unwrap();
    let path = tmp.path().join("admin_policies.json");
    write_policies(tmp.path(), serde_json::json!({"displayName":"First identity"}));
    let original_time = std::fs::metadata(&path).unwrap().modified().unwrap();
    let app = fresh_server(tmp.path()).await;
    let (_, _, before) = get(&app, "/").await;
    assert!(before.contains("<title>First identity</title>"));
    write_policies(tmp.path(), serde_json::json!({"displayName":"Second identity"}));
    // Deterministic equivalent of caching old bytes against a newer rename's
    // timestamp: both versions have the same cache metadata, different content.
    std::fs::File::options().write(true).open(&path).unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(original_time)).unwrap();
    let (_, _, after) = get(&app, "/channels/deep-link").await;
    assert!(after.contains("<title>Second identity</title>"));
    assert!(!after.contains("<title>First identity</title>"));
}

/// Other apps show a link with a name, a line and a picture. They run no scripts, so the page has to come with them,
/// for the community it belongs to and with the whole address somebody asked at.
#[tokio::test]
async fn a_link_shows_what_it_leads_to() {
    type Headers = &'static [(&'static str, &'static str)];
    /// The head of the page, which is all that other apps read, and the mark a browser sends with its next request.
    async fn ask(app: &axum::Router, path: &str, headers: Headers) -> (String, String) {
        let mut request = Request::get(path);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let mark = response.headers().get("etag").map(|mark| mark.to_str().unwrap().to_owned()).unwrap_or_default();
        let page = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let page = String::from_utf8_lossy(&page).into_owned();
        assert!(!page.contains("wabi-link-preview"), "the place for the lines is filled");
        for what in ["og:title", "og:description", "og:image"] {
            assert!(page.matches(&format!("\"{what}\"")).count() <= 1, "{path}: one {what}, or an app picks the wrong one");
        }
        (page.split("</head>").next().unwrap().to_owned(), mark)
    }
    let says = |head: &str, what: &str, words: &str| head.contains(&format!(r#"<meta property="{what}" content="{words}" />"#));
    let named = "Tom &amp; &quot;Jerry&quot;";
    let public: Headers = &[("host", "wabi.example.org"), ("x-forwarded-proto", "https"), ("x-forwarded-for", "203.0.113.7")];
    let at_home: Headers = &[("host", "192.168.1.20:3001")];

    let tmp = tempfile::TempDir::new().unwrap();
    write_policies(tmp.path(), serde_json::json!({ "displayName": "Tom & \"Jerry\"" }));
    let app = server_with_community_at(tmp.path(), Some("/den")).await;
    for path in ["/den", "/c/some-room", "/?invite=old"] {
        let (head, _) = ask(&app, path, public).await;
        assert!(says(&head, "og:title", named), "{path}");
        assert!(says(&head, "og:image", "https://wabi.example.org/link-preview.jpg"), "{path}");
    }
    let (head, _) = ask(&app, "/join", public).await;
    assert!(says(&head, "og:title", &format!("You&#39;re invited to {named}")));
    // The opening page belongs to nobody, also right after the community's own page was asked for.
    for path in ["/", "/?"] {
        let (head, _) = ask(&app, path, public).await;
        assert!(says(&head, "og:title", "Wabi: your group, under its own roof"), "{path}");
        assert!(!head.contains(&format!("content=\"{named}")), "{path}");
    }
    let (status, headers, _) = get(&app, "/link-preview.jpg").await;
    assert_eq!((status, headers["content-type"].to_str().unwrap()), (StatusCode::OK, "image/jpeg"));

    // One server asked at two addresses in turns: everybody gets their own. At home it is plain http, with a port.
    let (_, mark) = ask(&app, "/den", public).await;
    for (headers, picture) in [(at_home, "http://192.168.1.20:3001/link-preview.jpg"), (public, "https://wabi.example.org/link-preview.jpg")] {
        assert!(says(&ask(&app, "/den", headers).await.0, "og:image", picture));
    }
    for (headers, answer) in [(at_home, StatusCode::OK), (public, StatusCode::NOT_MODIFIED)] {
        let mut request = Request::get("/den").header("if-none-match", &mark);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        assert_eq!(app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap().status(), answer);
    }

    // What is no address never gets into the page. Then there is only no picture.
    for host in ["a\"><script>", "example.org:abc", "[broken", "example.org:99999"] {
        let request = Request::get("/den").header("host", host).body(Body::empty()).unwrap();
        let page = axum::body::to_bytes(app.clone().oneshot(request).await.unwrap().into_body(), usize::MAX).await.unwrap();
        let page = String::from_utf8_lossy(&page).into_owned();
        assert!(says(&page, "og:title", named), "{host}");
        assert!(!page.contains("og:image") && !page.contains(host), "{host}");
    }
    let (head, _) = ask(&app, "/den", &[("host", "wabi.example.org"), ("x-forwarded-proto", "javascript")]).await;
    assert!(says(&head, "og:image", "http://wabi.example.org/link-preview.jpg"));
    // An Anchor asks at the address inside, and nobody outside gets to read that.
    let (head, _) = ask(&app, "/den", &[("host", "10.0.0.5:3001"), ("x-forwarded-for", "203.0.113.7")]).await;
    assert!(says(&head, "og:title", named));
    assert!(!head.contains("og:image") && !head.contains("10.0.0.5"));

    // Without an address of its own, `/` is the community, and without a name it is Wabi.
    let bare = tempfile::TempDir::new().unwrap();
    let app = fresh_server(bare.path()).await;
    assert!(says(&ask(&app, "/", public).await.0, "og:title", "Wabi"));
    assert!(says(&ask(&app, "/join", public).await.0, "og:title", "You&#39;re invited"));
}

/// A script or style this build does not hold is a 404, never the page shell:
/// a browser that stored the shell under a script's address could not load
/// that screen again.
#[tokio::test]
async fn a_missing_build_file_is_not_found_not_the_shell() {
    let dir = tempfile::tempdir().unwrap();
    let app = fresh_server(dir.path()).await;
    for path in ["/_app/immutable/chunks/absent-version.js", "/_app/immutable/assets/absent.css", "/_app/version.json.missing"] {
        let (status, headers, body) = get(&app, path).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        assert!(!headers.get("content-type").unwrap().to_str().unwrap().contains("html"), "{path}");
        assert_eq!(headers.get("cache-control").unwrap(), "no-store", "{path}");
        assert!(!body.contains("<html"), "{path}");
    }
    // A deep link is still the page.
    let (status, headers, _) = get(&app, "/channels/x").await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get("content-type").unwrap().to_str().unwrap().contains("html"));
}

/// Build files come in the small form the build made, and every copy a browser
/// keeps is good for all of its requests. With `Vary: Origin` the offline copy
/// was never found: a start without a connection stayed empty.
#[tokio::test]
async fn build_files_are_small_and_the_same_for_every_request() {
    let dir = tempfile::tempdir().unwrap();
    let app = fresh_server(dir.path()).await;
    let (_, _, page) = get(&app, "/").await;
    let start = page.find("/_app/immutable/entry/start.").expect("the page names its first script");
    let path = &page[start..start + page[start..].find(".js").unwrap() + 3];
    // The first of them is the app's own, whatever the build calls that file.
    let styles = page.find("\"styles\":").expect("the page names its styles");
    let style = styles + page[styles..].find("/_app/immutable/assets/").expect("a style with an address");
    let style = &page[style..style + page[style..].find(".css").unwrap() + 4];

    let ask = |path: String, encoding: &'static str| {
        let app = app.clone();
        async move {
            let request = Request::get(path)
                .header("origin", "http://localhost:5173")
                .header("accept-encoding", encoding)
                .body(Body::empty())
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            let (parts, body) = response.into_parts();
            (parts.status, parts.headers, axum::body::to_bytes(body, usize::MAX).await.unwrap())
        }
    };
    let (status, plain, whole) = ask(style.into(), "identity").await;
    assert_eq!(status, StatusCode::OK);
    assert!(plain.get("content-encoding").is_none());
    let (status, small, bytes) = ask(style.into(), "gzip, deflate, br").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(small.get("content-encoding").unwrap(), "br");
    assert_eq!(small.get("content-type").unwrap(), "text/css");
    assert!(bytes.len() * 4 < whole.len());
    let (_, refused, _) = ask(style.into(), "br;q=0").await;
    assert!(refused.get("content-encoding").is_none());

    for (name, headers) in [("plain", &plain), ("small", &small)] {
        assert_eq!(headers.get("vary").unwrap(), "accept-encoding", "{name}");
        assert_eq!(headers.get("cache-control").unwrap(), "public, max-age=31536000, immutable", "{name}");
        assert!(headers.get("access-control-allow-origin").is_none(), "{name}");
        assert!(headers.get("access-control-allow-credentials").is_none(), "{name}");
    }
    let (status, _, _) = ask(format!("{style}.br"), "br").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "the small form has no address of its own");

    // Only build files: an answer of the API still depends on who asks.
    let (_, api, _) = ask("/api/setup/status".into(), "identity").await;
    assert_eq!(api.get("access-control-allow-origin").unwrap(), "http://localhost:5173");
    assert!(api.get_all("vary").iter().any(|value| value.to_str().unwrap().contains("origin")));
    let (status, script, _) = ask(path.into(), "br").await;
    assert_eq!((status, script.get("vary").unwrap().to_str().unwrap()), (StatusCode::OK, "accept-encoding"));
}

#[tokio::test]
async fn an_unchanged_page_or_worker_is_not_sent_again() {
    let dir = tempfile::tempdir().unwrap();
    let app = fresh_server(dir.path()).await;
    let ask = |path: &'static str, tag: Option<String>| {
        let app = app.clone();
        async move {
            let mut request = Request::get(path);
            if let Some(tag) = tag {
                request = request.header("if-none-match", tag);
            }
            let response = app.oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
            let (status, headers) = (response.status(), response.headers().clone());
            (status, headers, axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap())
        }
    };
    for path in ["/", "/sw.js"] {
        let (status, headers, body) = ask(path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(!body.is_empty(), "{path}");
        let tag = headers["etag"].to_str().unwrap().to_string();
        // A proxy may drop the W/ or put several in one line.
        for sent in [tag.clone(), tag.trim_start_matches("W/").to_string(), format!("\"old\", {tag}")] {
            let (status, headers, body) = ask(path, Some(sent)).await;
            assert_eq!(status, StatusCode::NOT_MODIFIED, "{path}");
            assert_eq!(headers["cache-control"], "no-cache", "{path}");
            assert!(body.is_empty(), "{path}");
        }
        assert_eq!(ask(path, Some("\"old\"".into())).await.0, StatusCode::OK, "{path}");
    }
    let before = ask("/", None).await.1["etag"].clone();
    write_policies(dir.path(), serde_json::json!({ "displayName": "Another name" }));
    let (status, headers, _) = ask("/", Some(before.to_str().unwrap().into())).await;
    assert_eq!(status, StatusCode::OK, "a new name of the server is a new page");
    assert_ne!(headers["etag"], before);
}

/// Most servers have no Caddy in front that would add these, so the server says them itself.
#[tokio::test]
async fn every_page_says_that_no_other_site_may_frame_it() {
    let tmp = tempfile::TempDir::new().unwrap();
    let app = fresh_server(tmp.path()).await;
    for path in ["/", "/join", "/c/general", "/privacy"] {
        let (status, headers, _) = get(&app, path).await;
        assert_eq!(status, StatusCode::OK, "GET {path}");
        assert_eq!(headers["x-content-type-options"], "nosniff", "{path}");
        assert_eq!(headers["x-frame-options"], "SAMEORIGIN", "{path}");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'self'; base-uri 'self'", "{path}");
    }
    // The Allow page was stricter before, and stays so, with one rule and not two.
    let (_, headers, _) = get(&app, "/connect-ai/x").await;
    assert_eq!(headers.get_all("x-frame-options").iter().collect::<Vec<_>>(), ["DENY"]);
    assert_eq!(headers.get_all("content-security-policy").iter().collect::<Vec<_>>(), ["frame-ancestors 'none'"]);
    // Everything else keeps its kind, and gets no rules that are meant for pages.
    for path in ["/api/setup/status", "/sw.js", "/api/nothing-here"] {
        let (_, headers, _) = get(&app, path).await;
        assert_eq!(headers["x-content-type-options"], "nosniff", "{path}");
        assert!(!headers.contains_key("x-frame-options"), "{path}");
    }
    // A player in an app at another address has to hear that a file was refused, or it never asks for a new link.
    let (status, headers, _) = get(&app, "/uploads/never-was.webm").await;
    assert!(!status.is_success());
    assert!(!headers.contains_key("x-content-type-options"));
}

/// `WABI_COMMUNITY_PATH`: the community is at `/test`, and `/` names no server in its title, icon or colour.
#[tokio::test]
async fn a_community_with_its_own_address_leaves_the_first_page_without_a_name() {
    let brand = serde_json::json!({ "displayName": "Fort Night", "iconUrl": "/uploads/x.png", "accentColor": "#ff0055" });
    let tmp = tempfile::TempDir::new().unwrap();
    write_policies(tmp.path(), brand.clone());
    let app = server_with_community_at(tmp.path(), Some("/test")).await;
    // Twice: the second answer comes out of the memory of the first.
    for _ in 0..2 {
        for (path, named) in [("/", false), ("/test", true), ("/?invite=abc", true), ("/join", true), ("/c/general", true)] {
            let (status, headers, body) = get(&app, path).await;
            assert_eq!(status, StatusCode::OK, "GET {path}");
            if ["/", "/test"].contains(&path) {
                assert!(headers.contains_key("etag"), "{path}: a browser that has it gets a line, not the page");
                assert_eq!(headers["referrer-policy"], "no-referrer", "{path}");
            }
            assert!(body.contains(r#"window.__WABI_PLACE__ = "/test";"#), "{path}: the page does not know the address");
            // The copy a device keeps is the one of "/", and the community opens from it as well.
            assert!(body.contains(r#""brandName":"Fort Night""#), "{path}: the brand for the community's page");
            assert_eq!(body.contains("<title>Fort Night</title>"), named, "{path}: title");
            assert_eq!(body.contains(r#"href="/uploads/x.png" data-wabi-favicon"#), named, "{path}: icon");
            assert_eq!(body.contains(r##"content="#ff0055""##), named, "{path}: colour");
        }
    }
    let (status, _, setup) = get(&app, "/api/setup/status").await;
    assert_eq!(status, StatusCode::OK);
    assert!(setup.contains(r#""communityPath":"/test""#), "the server tells where its community is: {setup}");
    let without = tempfile::TempDir::new().unwrap();
    write_policies(without.path(), brand);
    let without_app = fresh_server(without.path()).await;
    let (status, _, setup) = get(&without_app, "/api/setup/status").await;
    assert_eq!(status, StatusCode::OK);
    assert!(setup.contains(r#""communityPath":null"#), "without the setting there is no community path: {setup}");
    let (_, _, body) = get(&without_app, "/").await;
    assert!(body.contains("window.__WABI_PLACE__ = /*__WABI_PLACE__*/null;"), "without the setting nothing changes");
    assert!(body.contains("<title>Fort Night</title>"));
}
