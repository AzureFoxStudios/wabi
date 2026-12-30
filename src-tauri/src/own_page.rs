//! One gate in front of every native command.
//!
//! Tauri checks its permission list for plugin commands only. Wabi's own
//! commands (microphone, private network, planner, files) would answer whatever
//! page a window shows, so this asks first who is calling: the page in the
//! window, and on Windows also the frame inside it. The checks inside
//! the commands stay: this one is in front of them, not in their place.
//!
//! An app command manifest in `build.rs` would list the commands a second time,
//! there and in both capability files, and a forgotten one would disappear on
//! that platform. Here a new command works in the main window and nowhere else.
use tauri::{
    http::{header::ORIGIN, HeaderMap},
    ipc::Invoke,
    Runtime, Url,
};

/// Pop-out windows are labelled `detached-…`.
pub(crate) const POP_OUT: &str = "detached-";
/// All a pop-out may ask for. Calls, credentials and files belong to `main`.
const POP_OUT_COMMANDS: [&str; 2] = ["open_external_url", "get_platform"];
const REFUSED: &str = "This command is available only to Wabi's own page in its own window";

/// Whether an address is the app bundled with this binary, or with `development`
/// the dev server.
pub(crate) fn is_own_page(url: &Url, development: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let packaged = url.port().is_none()
        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
            || (matches!(url.scheme(), "http" | "https")
                && url.host_str() == Some("tauri.localhost")));
    let development = development
        && url.scheme() == "http"
        && url.host_str() == Some("localhost")
        && url.port() == Some(5173);
    packaged || development
}

/// Whether the page that made the call is Wabi's own, where the call says so.
///
/// On Windows every frame inside a page is given what it needs to call native
/// commands, while the window's address stays ours. The app's content policy lets
/// no outside frame in today; this holds if it ever does. Calls
/// made with `fetch` carry the caller's origin, which the webview writes and a
/// page cannot change; Tauri refuses one without it. The other way in,
/// `postMessage`, has no origin and answers the main frame only.
fn sent_by_own_page(headers: &HeaderMap, development: bool) -> bool {
    headers.get_all(ORIGIN).iter().all(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(|origin| Url::parse(origin).ok())
            .is_some_and(|origin| is_own_page(&origin, development))
    })
}

/// Whether a window may use a command while it shows this address.
fn may_call(label: &str, url: &Url, command: &str, development: bool) -> bool {
    is_own_page(url, development)
        && (label == "main"
            || (label.starts_with(POP_OUT) && POP_OUT_COMMANDS.contains(&command)))
}

/// Wrap the generated command handler. A webview gives the new address only once
/// the new page is there, so a page on its way out still counts as itself
/// (measured on WebKitGTK; `scripts/desktop-own-pages-smoke.mjs` watches it).
pub(crate) fn only_own_pages<R: Runtime>(
    commands: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let webview = invoke.message.webview_ref();
        let allowed = sent_by_own_page(invoke.message.headers(), DEV_SERVER_IS_OURS)
            && webview.url().is_ok_and(|url| {
                may_call(webview.label(), &url, invoke.message.command(), DEV_SERVER_IS_OURS)
            });
        if !allowed {
            invoke.resolver.reject(REFUSED);
            return true;
        }
        commands(invoke)
    }
}

/// Whether the dev server counts as Wabi's own page: only under `tauri dev`. That this is a debug build
/// does not say it, because the Android app that people install is one too, and on a phone any other
/// app may answer at that address.
const DEV_SERVER_IS_OURS: bool = cfg!(debug_assertions) && tauri::is_dev();

/// A file dropped on a window opens in it where the page does not stop that, and
/// Wabi would be gone. No page of ours ever goes to a file. On Android nothing at all
/// but our own pages (`may_show`).
pub(crate) fn never_show_files<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("never-show-files").on_navigation(|webview, url| {
        use tauri::Manager;
        // Nor to the door of the private tunnel: it would turn the window away, and Wabi would be gone.
        may_show(url, cfg!(target_os = "android")) && webview.try_state::<crate::tailcat::TailcatState>().is_none_or(|door| door.key_header(url).is_none())
    }).build()
}

/// On Android the microphone and the camera are given to the app, and the part
/// that shows the page (wry's `RustWebChromeClient`) hands them to whatever page
/// asks. A site opened in Wabi's window could listen, so none gets in. Nor does a
/// link for another program (`mailto:`): the window would show an error in place of
/// Wabi. The page hands both on to the phone (`outsideLinks.ts`). Android does not
/// ask here about a form that is sent with POST. The app has none, and what other
/// people write is shown without its forms.
fn may_show(url: &Url, android: bool) -> bool {
    if android {
        is_own_page(url, false) || url.as_str() == "about:blank"
    } else {
        url.scheme() != "file"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_never_opens_a_file_of_the_computer() {
        for (url, may) in [("file:///home/someone/notes.txt", false), ("FILE:///C:/x", false), ("tauri://localhost/", true), ("http://tauri.localhost/", true), ("about:blank", true)] {
            for android in [false, true] {
                assert_eq!(may_show(&Url::parse(url).unwrap(), android), may, "{url}");
            }
        }
    }

    #[test]
    fn on_android_nothing_but_wabi_gets_into_the_window_that_may_listen() {
        for (url, may) in [
            ("https://example.com/", false),
            ("http://192.168.1.5:3001/uploads/a.png", false),
            ("http://tauri.localhost:8080/", false),
            ("https://tauri.localhost.evil.invalid/", false),
            // Never the dev server, although this is no release: neither is the app people install.
            ("http://localhost:5173/", false),
            // Each of these would be an error page, or text of whoever wrote the link.
            ("mailto:somebody@example.com", false),
            ("tel:123", false),
            ("steam://run/1", false),
            ("data:text/html,hello", false),
            ("http://tauri.localhost/personal", true),
        ] {
            assert_eq!(may_show(&Url::parse(url).unwrap(), true), may, "{url}");
            // The computer's window has other locks (`linux_media.rs`, the system's own question).
            assert!(may_show(&Url::parse(url).unwrap(), false), "{url}");
        }
    }

    fn may(label: &str, url: &str, command: &str, development: bool) -> bool {
        may_call(label, &Url::parse(url).unwrap(), command, development)
    }

    #[test]
    fn the_main_window_on_our_own_page_gets_every_command() {
        // Linux, macOS and iOS; Windows and Android.
        for url in ["tauri://localhost/", "http://tauri.localhost/personal", "https://tauri.localhost/"] {
            for command in ["voice_capture_start", "secure_auth_get", "open_external_url", "a_new_command"] {
                assert!(may("main", url, command, false), "{url} {command}");
            }
        }
    }

    #[test]
    fn the_dev_server_counts_only_when_told_so() {
        assert!(may("main", "http://localhost:5173/", "greet", true));
        assert!(!may("main", "http://localhost:5173/", "greet", false));
        assert!(!may("main", "http://127.0.0.1:5173/", "greet", true));
    }

    #[test]
    fn an_outside_page_gets_nothing_in_any_window() {
        for url in [
            "https://example.com/",
            "http://localhost:3001/",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost.evil.invalid/",
            "http://user@tauri.localhost/",
            "file:///tmp/page.html",
            "about:blank",
            "data:text/html,hello",
        ] {
            for label in ["main", "detached-chat-1"] {
                for command in ["voice_capture_start", "get_platform", "open_external_url"] {
                    assert!(!may(label, url, command, true), "{label} {url} {command}");
                }
            }
        }
    }

    #[test]
    fn a_pop_out_gets_only_what_it_needs() {
        let url = "tauri://localhost/detached?kind=server-map";
        assert!(may("detached-server-map-1-2", url, "open_external_url", false));
        assert!(may("detached-server-map-1-2", url, "get_platform", false));
        for command in ["voice_capture_start", "secure_auth_get", "workspace_export_file", "host_quit", "voice_shutdown", "open_panel_window"] {
            assert!(!may("detached-server-map-1-2", url, command, true), "{command}");
        }
    }

    #[test]
    fn a_frame_of_another_site_inside_our_page_gets_nothing() {
        let sent_by = |origins: &[&str], development| {
            let mut headers = HeaderMap::new();
            for origin in origins {
                headers.append(ORIGIN, origin.parse().unwrap());
            }
            sent_by_own_page(&headers, development)
        };
        for own in ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"] {
            assert!(sent_by(&[own], false), "{own}");
        }
        assert!(sent_by(&["http://localhost:5173"], true));
        assert!(!sent_by(&["http://localhost:5173"], false));
        // `null` is a sandboxed frame.
        for other in ["https://www.youtube.com", "http://ipc.localhost", "http://tauri.localhost:8080", "null", ""] {
            assert!(!sent_by(&[other], true), "{other:?}");
            assert!(!sent_by(&["tauri://localhost", other], true), "{other:?} beside ours");
        }
        // `postMessage` says no origin: the window's address decides.
        assert!(sent_by(&[], false));
    }

    #[test]
    fn a_window_with_another_label_gets_nothing() {
        for label in ["model-viewer", "", "Main", "main-2", "detached"] {
            assert!(!may(label, "tauri://localhost/", "get_platform", true), "{label}");
        }
    }
}
