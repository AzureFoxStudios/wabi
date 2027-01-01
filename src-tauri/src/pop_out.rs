//! A panel in a window of its own.
//!
//! The page has no permission to make windows, because it could then make any.
//! It asks for this one kind: Wabi's own `/detached` page, under a name and an
//! address written here. `capabilities/detached.json` says what the new window
//! may do, and `own_page.rs` which commands it may call.
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

use crate::own_page::POP_OUT;

/// Longer than any panel id (80), server address or title the page writes.
const MAX_PANEL: usize = 200;
const MAX_SERVER: usize = 2000;
const MAX_TITLE: usize = 200;

/// The page's address inside the app. Both texts are encoded whole, so neither
/// can lead to another page or add a word of its own to the question.
fn page_address(panel: &str, server: &str) -> Result<String, String> {
    if panel.is_empty() || panel.len() > MAX_PANEL {
        return Err("This is not a panel".into());
    }
    let known = url::Url::parse(server).is_ok_and(|url| matches!(url.scheme(), "http" | "https"));
    if !known || server.len() > MAX_SERVER {
        return Err("This is not the address of a server".into());
    }
    let encode = |text| utf8_percent_encode(text, NON_ALPHANUMERIC);
    Ok(format!(
        "/detached?panel={}&server={}",
        encode(panel),
        encode(server)
    ))
}

/// A window title on one line. Other people choose what a channel is called.
fn window_title(title: &str) -> String {
    title
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TITLE)
        .collect()
}

fn new_label() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("Cannot name the new window: {e}"))?;
    Ok(format!(
        "{POP_OUT}{}",
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

/// Open a panel in a window of its own and answer with the window's label.
/// Async on purpose: on Windows, a window made in a synchronous command hangs.
#[tauri::command]
pub async fn open_panel_window(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    panel: String,
    server: String,
    title: String,
    wide: bool,
) -> Result<String, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if !crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        return Err("Panels are opened from Wabi's local main window".into());
    }
    let (address, title, label) = (
        page_address(&panel, &server)?,
        window_title(&title),
        new_label()?,
    );
    #[cfg(not(mobile))]
    {
        let (width, height) = if wide { (960.0, 760.0) } else { (460.0, 720.0) };
        let new = tauri::WebviewWindowBuilder::new(
            &app,
            &label,
            tauri::WebviewUrl::App(address.into()),
        );
        #[cfg(target_os = "linux")]
        let bare = crate::linux_window::begins_bare();
        // Shown when it has its title bar: a window that gets its frame while it is on the screen
        // grows by the frame's shadow.
        #[cfg(target_os = "linux")]
        let new = new.decorations(!bare).visible(!bare);
        let _opened = new
            .title(title)
            .inner_size(width, height)
            .min_inner_size(300.0, 320.0)
            .center()
            .focused(true)
            // Dropped files go to the page, as in the main window (`dragDropEnabled`).
            .disable_drag_drop_handler()
            .build()
            .map_err(|e| e.to_string())?;
        #[cfg(target_os = "linux")]
        {
            let window = _opened.clone();
            _opened
                .run_on_main_thread(move || {
                    if let Err(error) = crate::linux_window::show_title_bar(&window) {
                        log::warn!("A panel's window has no title bar: {error}");
                    }
                    if bare {
                        if let Err(error) = window.show() {
                            log::warn!("A panel's window did not come up: {error}");
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(label)
    }
    #[cfg(mobile)]
    {
        let _ = (app, address, title, label, wide);
        Err("Windows of their own are not available on mobile".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::own_page::is_own_page;
    use tauri::Url;

    /// Also read by `frontend/src/lib/detachedPanels.test.ts`: what is written
    /// here must come out there as it went in.
    const ADDRESSES: &str = include_str!("pop_out_addresses.json");

    #[test]
    fn whatever_the_page_names_the_window_shows_our_own_detached_page() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(ADDRESSES).unwrap();
        assert!(rows.len() >= 7);
        for row in &rows {
            let text = |key: &str| row[key].as_str().unwrap();
            let address = page_address(text("panel"), text("server")).unwrap();
            assert_eq!(address, text("address"));
            // How Tauri makes the full address: Linux and macOS, Windows, a debug build.
            for app in [
                "tauri://localhost",
                "http://tauri.localhost",
                "http://localhost:5173/",
            ] {
                let url = Url::parse(app).unwrap().join(&address).unwrap();
                assert!(is_own_page(&url, true), "{url}");
                assert_eq!((url.path(), url.fragment()), ("/detached", None), "{url}");
                let asked: Vec<_> = url.query_pairs().into_owned().collect();
                let wanted = [("panel", text("panel")), ("server", text("server"))];
                assert_eq!(
                    asked,
                    wanted.map(|(key, value)| (key.to_string(), value.to_string())),
                    "{url}"
                );
            }
        }
    }

    #[test]
    fn only_a_panel_and_a_web_address_of_ordinary_length_are_taken() {
        let server = "https://a.example";
        assert!(page_address("", server).is_err());
        assert!(page_address(&"p".repeat(MAX_PANEL), server).is_ok());
        assert!(page_address(&"p".repeat(MAX_PANEL + 1), server).is_err());
        for other in [
            "",
            "a.example",
            "/detached",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "tauri://localhost",
        ] {
            assert!(page_address("users", other).is_err(), "{other}");
        }
        let long = |length: usize| format!("{server}/{}", "x".repeat(length - server.len() - 1));
        assert!(page_address("users", &long(MAX_SERVER)).is_ok());
        assert!(page_address("users", &long(MAX_SERVER + 1)).is_err());
    }

    #[test]
    fn a_title_is_one_short_line() {
        assert_eq!(window_title("#ห้อง · Wabi"), "#ห้อง · Wabi");
        assert_eq!(window_title("a\nb\u{0}c\u{1b}[31m\u{85}d"), "abc[31md");
        assert_eq!(window_title(&"ก".repeat(500)).chars().count(), MAX_TITLE);
    }

    #[test]
    fn every_window_gets_a_name_of_its_own_that_has_few_rights() {
        let (one, other) = (new_label().unwrap(), new_label().unwrap());
        assert_ne!(one, other);
        assert!(
            one.starts_with("detached-") && one.len() == "detached-".len() + 32,
            "{one}"
        );
    }

    #[test]
    fn a_window_that_is_not_main_or_shows_another_page_opens_nothing() {
        let may = |label: &str, url: &str| {
            crate::hosting::local_main_origin(label, &Url::parse(url).unwrap(), false)
        };
        assert!(may("main", "tauri://localhost/personal"));
        assert!(!may(
            &new_label().unwrap(),
            "tauri://localhost/detached?panel=users"
        ));
        assert!(!may("main", "https://example.com/"));
    }
}
