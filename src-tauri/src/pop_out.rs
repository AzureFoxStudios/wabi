//! A panel in a window of its own.
//!
//! The page has no permission to make windows, because it could then make any.
//! It gets two kinds. The usual one is blank and the main page draws in it: the page
//! says that it opens one (`announce_panel_window`), opens it (`window.open`), and
//! the main window answers (`main_window`). Such a window is a part of the main page
//! and can do what that one can; on Linux its calls even arrive as the main window's.
//! So nothing but that one blank page ever shows in there, and it opens no other.
//! Where that cannot be, macOS for now, it is Wabi's own `/detached` page, under a
//! name and an address written here. `capabilities/detached.json` says what that one
//! may do, and `own_page.rs` which commands it may call.
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};

use crate::own_page::POP_OUT;

/// Longer than any panel id (80), server address or title the page writes.
const MAX_PANEL: usize = 200;
const MAX_SERVER: usize = 2000;
const MAX_TITLE: usize = 200;
/// The smallest such a window gets, in the page's own pixels: thinner than a phone, and the page still
/// has its header, messages and field there (`panel-window-size-browser-smoke.mjs`).
const SMALLEST: (f64, f64) = (220.0, 200.0);
/// What the main page draws in. No capability names it: the main page asks for what it needs itself.
const DRAWN: &str = "drawn-";
/// About what the system's title bar takes on top of that. A drawn window has none: its page draws one
/// (`PanelWindowFrame.svelte`), as the main window's does.
const TITLE_BAR: f64 = 40.0;

/// The size of the page in its own pixels, and where the window stood: its corner as
/// `tauri://move` tells it, in those of the screen.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Place {
    width: f64,
    height: f64,
    x: Option<i32>,
    y: Option<i32>,
}

/// The part of a screen a window may take, and how many of its pixels are one of the page's.
#[derive(Clone, Copy)]
struct Screen {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale: f64,
}

impl From<&tauri::Monitor> for Screen {
    fn from(monitor: &tauri::Monitor) -> Self {
        let area = monitor.work_area();
        Self {
            x: area.position.x.into(),
            y: area.position.y.into(),
            width: area.size.width.into(),
            height: area.size.height.into(),
            scale: monitor.scale_factor(),
        }
    }
}

/// How large a window opens, and where: as it was last, all of it on the screen it stood on.
/// Without a place when none of it would be on a screen that is there.
fn fit(place: Place, screens: &[Screen], bar: f64) -> ((f64, f64), Option<(i32, i32)>) {
    let (width, height) = (place.width.max(SMALLEST.0), place.height.max(SMALLEST.1));
    let corner = place.x.zip(place.y).map(|(x, y)| (f64::from(x), f64::from(y)));
    let shared = |at: f64, size: f64, from: f64, room: f64| (at + size).min(from + room) - at.max(from);
    let on = corner.and_then(|(x, y)| {
        screens
            .iter()
            .map(|s| {
                let across = shared(x, width * s.scale, s.x, s.width);
                let down = shared(y, (height + bar) * s.scale, s.y, s.height);
                (s, across.max(0.0) * down.max(0.0))
            })
            .filter(|(_, shared)| *shared > 0.0)
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(s, _)| (s, x, y))
    });
    let Some(screen) = on.map(|(s, ..)| s).or(screens.first()) else {
        return ((width.min(4000.0), height.min(4000.0)), None);
    };
    let size = (
        width.min((screen.width / screen.scale).max(SMALLEST.0)),
        height.min((screen.height / screen.scale - bar).max(SMALLEST.1)),
    );
    let inside = |at: f64, size: f64, from: f64, room: f64| at.min(from + room - size).max(from).round() as i32;
    let corner = on.map(|(s, x, y)| {
        (
            inside(x, size.0 * s.scale, s.x, s.width),
            inside(y, (size.1 + bar) * s.scale, s.y, s.height),
        )
    });
    (size, corner)
}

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

fn new_label(kind: &str) -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("Cannot name the new window: {e}"))?;
    Ok(format!(
        "{kind}{}",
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
    place: Place,
) -> Result<String, String> {
    only_from_main(&window)?;
    let (address, title, label) = (
        page_address(&panel, &server)?,
        window_title(&title),
        new_label(POP_OUT)?,
    );
    #[cfg(not(mobile))]
    {
        make(&app, &label, tauri::WebviewUrl::App(address.into()), title, place, None)?;
        Ok(label)
    }
    #[cfg(mobile)]
    {
        let _ = (app, address, title, label, place);
        Err("Windows of their own are not available on mobile".into())
    }
}

fn only_from_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if crate::hosting::local_main_origin(window.label(), &url, cfg!(debug_assertions)) {
        Ok(())
    } else {
        Err("Panels are opened from Wabi's local main window".into())
    }
}

/// How long the page may take from saying that it opens a window until it does.
const SOON: std::time::Duration = std::time::Duration::from_secs(5);

/// The window the main page has said it opens next. A window that shows a part of
/// that page is opened by the page itself (`window.open`, `panelPage.ts`), and
/// comes to `answer`. Which one that is only the page knows, so it says so first.
#[derive(Default)]
pub struct Announced(std::sync::Mutex<Option<Next>>);

struct Next {
    since: std::time::Instant,
    label: String,
    title: String,
    place: Place,
    ground: Option<[u8; 3]>,
}

impl Announced {
    /// Once, and only while it is fresh: any other window a page asks for gets none.
    fn take(&self, url: &tauri::Url) -> Option<Next> {
        let next = self.0.lock().ok()?.take()?;
        (url.as_str() == "about:blank" && next.since.elapsed() < SOON).then_some(next)
    }
}

/// The page opens a blank window next and draws a panel in it. Answers with the window's label.
/// `ground` is the colour the panel stands on: without it the window is white until the first picture.
/// Refused on macOS: nobody has tried there whether the two pages reach each other.
#[tauri::command]
pub fn announce_panel_window(
    window: tauri::WebviewWindow,
    announced: tauri::State<'_, Announced>,
    title: String,
    place: Place,
    ground: Option<[u8; 3]>,
) -> Result<String, String> {
    only_from_main(&window)?;
    if cfg!(any(mobile, target_os = "macos")) {
        return Err("This system draws no window from another page".into());
    }
    let label = new_label(DRAWN)?;
    let next = Next {
        since: std::time::Instant::now(),
        label: label.clone(),
        title: window_title(&title),
        place,
        ground,
    };
    *announced.0.lock().map_err(|e| e.to_string())? = Some(next);
    Ok(label)
}

/// The main window as `tauri.conf.json` describes it. It is made here because only
/// a window made here can answer a page that asks for another one.
#[cfg(not(mobile))]
pub fn main_window(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{webview::NewWindowResponse, Manager};
    for config in app.config().app.windows.iter().filter(|window| window.label == "main") {
        let handle = app.handle().clone();
        let builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
        builder
            .on_new_window(move |url, features| {
                let Some(next) = handle.state::<Announced>().take(&url) else {
                    return NewWindowResponse::Deny;
                };
                let blank = tauri::WebviewUrl::External(url);
                match make(&handle, &next.label, blank, next.title, next.place, Some((features, next.ground))) {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(error) => {
                        log::error!("A panel's window could not be made: {error}");
                        NewWindowResponse::Deny
                    }
                }
            })
            .build()?;
    }
    Ok(())
}

/// The main page is gone, loaded again for example, and with it everything it drew.
#[cfg(not(mobile))]
pub fn close_drawn(app: &tauri::AppHandle) {
    use tauri::Manager;
    for window in app.webview_windows().values().filter(|window| window.label().starts_with(DRAWN)) {
        if let Err(error) = window.destroy() {
            log::warn!("A panel's window stays although nobody draws in it: {error}");
        }
    }
}

/// The zoom is the whole app's.
#[cfg(not(mobile))]
pub fn zoom_drawn(app: &tauri::AppHandle, level: f64) {
    use tauri::Manager;
    for window in app.webview_windows().values().filter(|window| window.label().starts_with(DRAWN)) {
        if let Err(error) = window.set_zoom(level) {
            log::warn!("A panel's window keeps its size of text: {error}");
        }
    }
}

#[cfg(not(mobile))]
fn make(
    app: &tauri::AppHandle,
    label: &str,
    page: tauri::WebviewUrl,
    title: String,
    place: Place,
    opener: Option<(tauri::webview::NewWindowFeatures, Option<[u8; 3]>)>,
) -> Result<tauri::WebviewWindow, String> {
    let screens: Vec<Screen> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(Screen::from)
        .collect();
    // The page counts in its own pixels, which are larger while it is zoomed in.
    let drawn = opener.is_some();
    let zoom = if drawn { crate::desktop::zoom(app) } else { 1.0 };
    let place = Place { width: place.width * zoom, height: place.height * zoom, ..place };
    let ((width, height), corner) = fit(place, &screens, if drawn { 0.0 } else { TITLE_BAR });
    let new = tauri::WebviewWindowBuilder::new(app, label, page);
    // The page that asked draws in it, so both have to run in one place. It stays blank otherwise.
    let new = match opener {
        Some((features, ground)) => {
            let new = new
                .window_features(features)
                .on_navigation(|url| url.as_str() == "about:blank")
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            match ground {
                Some([red, green, blue]) => new.background_color(tauri::webview::Color(red, green, blue, 255)),
                None => new,
            }
        }
        None => new,
    };
    #[cfg(target_os = "linux")]
    let bare = !drawn && crate::linux_window::begins_bare();
    #[cfg(not(target_os = "linux"))]
    let bare = false;
    // Shown when it has its title bar: a window that gets its frame while it is on the screen
    // grows by the frame's shadow. And when it stands where it was.
    let later = bare || corner.is_some();
    let new = new.decorations(!drawn && !bare).visible(!later);
    let new = if corner.is_some() { new } else { new.center() };
    // On Linux this number would count the frame too where the app draws it (`hold_smallest`).
    #[cfg(not(target_os = "linux"))]
    let new = new.min_inner_size(SMALLEST.0, SMALLEST.1);
    let opened = new
        .title(title)
        .inner_size(width, height)
        .focused(true)
        // Dropped files go to the page, as in the main window (`dragDropEnabled`).
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    if (zoom - 1.0).abs() > f64::EPSILON {
        if let Err(error) = opened.set_zoom(zoom) {
            log::warn!("A panel's window has the usual size of text: {error}");
        }
    }
    if let Some((x, y)) = corner {
        // Wayland lets no program say where its window goes: there it is only as large as it was.
        let place = tauri::PhysicalPosition::new(x, y);
        #[cfg(target_os = "linux")]
        crate::linux_window::hold_place(&opened, place);
        if let Err(error) = opened.set_position(place) {
            log::warn!("A panel's window does not stand where it was: {error}");
        }
    }
    #[cfg(target_os = "linux")]
    {
        let window = opened.clone();
        opened
            .run_on_main_thread(move || {
                if let Err(error) = crate::linux_window::hold_smallest(&window, SMALLEST) {
                    log::warn!("A panel's window has no smallest size: {error}");
                }
                if !drawn {
                    if let Err(error) = crate::linux_window::show_title_bar(&window) {
                        log::warn!("A panel's window has no title bar: {error}");
                    }
                }
                if later {
                    if let Err(error) = window.show() {
                        log::warn!("A panel's window did not come up: {error}");
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "linux"))]
    if later {
        opened.show().map_err(|e| e.to_string())?;
    }
    Ok(opened)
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

    const SCREEN: Screen = Screen { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0, scale: 1.0 };
    /// Left of the first one, twice as sharp.
    const SECOND: Screen = Screen { x: -2560.0, y: 0.0, width: 2560.0, height: 1400.0, scale: 2.0 };

    fn place(width: f64, height: f64, corner: Option<(i32, i32)>) -> Place {
        Place { width, height, x: corner.map(|(x, _)| x), y: corner.map(|(_, y)| y) }
    }

    #[test]
    fn a_window_opens_as_large_and_where_it_was() {
        for (size, corner, screens) in [
            ((220.0, 200.0), (1700, 0), vec![SCREEN]),
            ((460.0, 720.0), (100, 200), vec![SCREEN]),
            ((300.0, 500.0), (-700, 20), vec![SCREEN, SECOND]),
        ] {
            assert_eq!(fit(place(size.0, size.1, Some(corner)), &screens, TITLE_BAR), (size, Some(corner)));
        }
        // Never opened before.
        assert_eq!(fit(place(460.0, 720.0, None), &[SCREEN], TITLE_BAR), ((460.0, 720.0), None));
    }

    #[test]
    fn a_window_never_opens_outside_a_screen_that_is_there() {
        // The second screen was unplugged.
        assert_eq!(fit(place(300.0, 500.0, Some((-700, 20))), &[SCREEN], TITLE_BAR), ((300.0, 500.0), None));
        // Half of it hung out, to the right and at the bottom; or the title bar was above the top.
        assert_eq!(fit(place(300.0, 500.0, Some((1800, 900))), &[SCREEN], TITLE_BAR).1, Some((1620, 500)));
        assert_eq!(fit(place(300.0, 500.0, Some((-100, -30))), &[SCREEN], TITLE_BAR).1, Some((0, 0)));
        // Most of it was on the second one.
        assert_eq!(fit(place(300.0, 500.0, Some((-500, 20))), &[SCREEN, SECOND], TITLE_BAR).1, Some((-600, 20)));
        // Larger than the screen that is left.
        let small = Screen { width: 800.0, height: 600.0, ..SCREEN };
        assert_eq!(fit(place(2000.0, 1300.0, Some((50, 50))), &[small], TITLE_BAR), ((800.0, 560.0), Some((0, 0))));
        // A drawn one has no title bar of the system: its page goes down to the edge, and may be as high as the screen.
        assert_eq!(fit(place(300.0, 500.0, Some((1800, 900))), &[SCREEN], 0.0).1, Some((1620, 540)));
        assert_eq!(fit(place(300.0, 2000.0, Some((50, 50))), &[SCREEN], 0.0), ((300.0, 1040.0), Some((50, 0))));
        // What Windows says of a minimised window, and where no screen is known.
        assert_eq!(fit(place(300.0, 500.0, Some((-32000, -32000))), &[SCREEN], TITLE_BAR).1, None);
        assert_eq!(fit(place(1e9, 1e9, Some((0, 0))), &[], TITLE_BAR), ((4000.0, 4000.0), None));
    }

    #[test]
    fn a_window_is_never_smaller_than_its_page_can_be() {
        for size in [(0.0, 0.0), (-5.0, 1.0), (219.0, 199.0)] {
            assert_eq!(fit(place(size.0, size.1, Some((0, 0))), &[SCREEN], TITLE_BAR).0, SMALLEST);
        }
    }

    #[test]
    fn a_title_is_one_short_line() {
        assert_eq!(window_title("#ห้อง · Wabi"), "#ห้อง · Wabi");
        assert_eq!(window_title("a\nb\u{0}c\u{1b}[31m\u{85}d"), "abc[31md");
        assert_eq!(window_title(&"ก".repeat(500)).chars().count(), MAX_TITLE);
    }

    #[test]
    fn every_window_gets_a_name_of_its_own_that_has_few_rights() {
        for kind in [POP_OUT, DRAWN] {
            let (one, other) = (new_label(kind).unwrap(), new_label(kind).unwrap());
            assert_ne!(one, other);
            assert!(one.starts_with(kind) && one.len() == kind.len() + 32, "{one}");
        }
        // Nothing is allowed under a drawn one's name.
        let rights = include_str!("../capabilities/detached.json").to_owned() + include_str!("../capabilities/default.json");
        assert!(rights.contains("\"detached-*\"") && !rights.contains("drawn"));
    }

    #[test]
    fn a_page_gets_the_window_it_said_it_opens_and_no_other() {
        let blank = Url::parse("about:blank").unwrap();
        let announced = Announced::default();
        let say = |since| {
            *announced.0.lock().unwrap() = Some(Next {
                since,
                label: new_label(DRAWN).unwrap(),
                title: "Wabi".into(),
                place: place(460.0, 720.0, None),
                ground: None,
            });
        };
        let now = std::time::Instant::now;
        assert!(announced.take(&blank).is_none(), "nobody said anything");
        say(now());
        assert!(announced.take(&blank).is_some());
        assert!(announced.take(&blank).is_none(), "one word, one window");
        for other in ["https://example.com/", "tauri://localhost/detached", "about:srcdoc", "data:text/html,x"] {
            say(now());
            assert!(announced.take(&Url::parse(other).unwrap()).is_none(), "{other}");
            assert!(announced.take(&blank).is_none(), "{other} used it up");
        }
        if let Some(before) = now().checked_sub(SOON) {
            say(before);
            assert!(announced.take(&blank).is_none(), "said too long ago");
        }
    }

    #[test]
    fn a_window_that_is_not_main_or_shows_another_page_opens_nothing() {
        let may = |label: &str, url: &str| {
            crate::hosting::local_main_origin(label, &Url::parse(url).unwrap(), false)
        };
        assert!(may("main", "tauri://localhost/personal"));
        assert!(!may(
            &new_label(POP_OUT).unwrap(),
            "tauri://localhost/detached?panel=users"
        ));
        assert!(!may("main", "https://example.com/"));
    }
}
