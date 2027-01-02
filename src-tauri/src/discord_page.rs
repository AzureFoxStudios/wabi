//! Discord's own page inside Wabi's window, in a surface of its own.
//!
//! It is made without Tauri on purpose: Tauri and wry put a script into every
//! page they show, and with it a way to the native commands. Here nothing of
//! ours gets in and nothing is read. All that comes out is what a browser shows
//! by itself: that the page is up, and the unread number in its title. The
//! sign-in stays in a folder of its own and nothing about it goes to a server.
//!
//! Wabi's page says where the surface stands and which parts Wabi covers
//! (`discord_place`), so a menu, a dialog or a call is never underneath.
use serde::{Deserialize, Serialize};
use url::Url;

#[cfg(target_os = "linux")]
#[path = "discord_page_chromium.rs"]
mod chromium;
#[cfg(target_os = "linux")]
#[path = "discord_engine.rs"]
mod discord_engine;
#[cfg(target_os = "linux")]
#[path = "discord_page_linux.rs"]
mod webkit;
/// Chromium where it can stand in Wabi's window, otherwise the system's own engine.
#[cfg(target_os = "linux")]
mod surface {
    use super::{chromium, discord_engine, webkit, News, Place};
    pub const THERE: bool = true;
    /// Asked once: it stays the same as long as Wabi runs. Main thread only.
    fn in_chromium() -> bool {
        thread_local!(static CHOICE: bool = chromium::possible());
        CHOICE.with(|choice| *choice)
    }
    pub fn engine() -> &'static str {
        use crate::linux_window as window;
        match (in_chromium(), discord_engine::forbidden()) {
            (true, _) if window::is_through_x11() => "chromium-through-x11",
            (true, _) => "chromium",
            (_, true) => "forbidden",
            _ if discord_engine::possible() && window::could_go_through_x11() => "chromium-after-restart",
            _ => "system",
        }
    }
    pub fn open(app: &tauri::AppHandle, place: Place) -> Result<(), String> { if in_chromium() { chromium::open(app, place) } else { webkit::open(app, place) } }
    pub fn place(place: Place) { if in_chromium() { chromium::place(place) } else { webkit::place(place) } }
    pub fn hide() { if in_chromium() { chromium::hide() } else { webkit::hide() } }
    pub fn close() { if in_chromium() { chromium::close() } else { webkit::close() } }
    pub fn again() { if in_chromium() { chromium::again() } else { webkit::again() } }
    /// The simple engine has no microphone to take back.
    pub fn take_back() { if in_chromium() { chromium::take_back() } }
    /// Chromium's helper asks by itself.
    pub fn answer(_: &str, _: bool) {}
    pub fn news() -> News { if in_chromium() { chromium::news() } else { webkit::news() } }
    pub use super::chromium::quit;
}
#[cfg(windows)]
#[path = "discord_page_windows.rs"]
mod webview2;
#[cfg(windows)]
mod surface {
    pub use super::webview2::{again, answer, close, hide, news, open, place, take_back};
    pub const THERE: bool = true;
    /// WebView2 is Chromium, and there is no choice to make.
    pub fn engine() -> &'static str { "chromium" }
}
#[cfg(not(any(target_os = "linux", windows)))]
mod surface {
    use super::Place;
    const NOT_HERE: &str = "Discord's page is not in this app yet";
    pub const THERE: bool = false;
    pub fn engine() -> &'static str { "system" }
    pub fn open(_: &tauri::AppHandle, _: Place) -> Result<(), String> { Err(NOT_HERE.into()) }
    pub fn place(_: Place) {}
    pub fn hide() {}
    pub fn close() {}
    pub fn again() {}
    pub fn take_back() {}
    pub fn answer(_: &str, _: bool) {}
    pub fn news() -> super::News { super::News::default() }
}

#[cfg(target_os = "linux")]
pub(crate) use surface::quit;

/// What the page listens for.
#[cfg(any(target_os = "linux", windows))]
pub(crate) const NEWS: &str = "discord-news";
/// Somebody pressed into Discord: a menu of Wabi's that is open closes.
#[cfg(any(target_os = "linux", windows))]
pub(crate) const PRESSED: &str = "discord-pressed";
/// Somebody pressed a notification of Discord's.
#[cfg(any(target_os = "linux", windows))]
pub(crate) const WANTED: &str = "discord-wanted";
/// A file from Discord lies in the downloads folder, or didn't make it.
#[cfg(target_os = "linux")]
pub(crate) const FILE: &str = "discord-file";

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FileNews {
    pub name: String,
    pub whole: bool,
}

#[cfg(any(target_os = "linux", windows))]
pub(crate) const START: &str = "https://discord.com/app";

/// In the page's own pixels. `page_width` tells how large one of them is on the window.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub page_width: f64,
    /// What Wabi shows over it, as left, top, width, height.
    #[serde(default)]
    pub cuts: Vec<[f64; 4]>,
    /// How dark it is behind a dialog, 0 to 1. Above 0 it takes no clicks.
    #[serde(default)]
    pub dim: f64,
    /// Wabi's own ground there, as CSS says a color.
    #[serde(default)]
    pub ground: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct News {
    /// It is running, in front or not, and takes memory.
    pub running: bool,
    /// Something of it is on the screen.
    pub ready: bool,
    /// The number in the title. `dot` is unread without a number.
    pub unread: u32,
    pub dot: bool,
    /// How much of Chromium is here, in percent, while it is being fetched.
    pub fetching: Option<u8>,
    /// The person lets it use the microphone or the camera.
    pub allowed: bool,
    /// It waits for a yes to the microphone (`audio`) or the camera (`video`), and Wabi's page asks.
    pub asks: Option<&'static str>,
    /// `line`: it could not be loaded. `stopped`: its process ended.
    pub trouble: Option<&'static str>,
}

/// Discord writes "(3) …" for mentions and "• …" for other unread messages.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn unread(title: &str) -> (u32, bool) {
    let title = title.trim_start();
    let number = title
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(')'))
        .and_then(|(number, _)| number.trim_end_matches('+').parse().ok())
        .unwrap_or(0);
    (number, number > 0 || title.starts_with('•'))
}

/// Discord's own app, for the window itself and its sign-in.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn is_discord(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some("discord.com") && url.port().is_none() && url.username().is_empty())
}

/// What a link that wants a window of its own gets.
#[derive(Debug, PartialEq)]
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
enum Way {
    /// A place in Discord: the same surface goes there.
    Here,
    /// A file somebody sent.
    Download,
    /// Everything else, in the person's browser.
    Browser,
    /// An empty window that Discord wants to fill itself, for a call on its own. In a browser it would stay empty.
    Window,
}

#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn way_of(url: &str) -> Way {
    let Ok(parsed) = Url::parse(url) else { return Way::Browser };
    let path = parsed.path();
    if is_discord(url) && ["/channels/", "/invite/", "/app", "/login"].iter().any(|start| path.starts_with(start)) {
        return Way::Here;
    }
    if is_discord(url) && path == "/popout" {
        return Way::Window;
    }
    // Pictures and clips open in the browser, as Discord's own button says.
    let shown = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".mp4", ".webm", ".mov"];
    if parsed.scheme() == "https"
        && matches!(parsed.host_str(), Some("cdn.discordapp.com" | "media.discordapp.net"))
        && path.starts_with("/attachments/")
        && !shown.iter().any(|end| path.to_ascii_lowercase().ends_with(end))
    {
        return Way::Download;
    }
    Way::Browser
}

/// Left, top, width and height in the window, and how large one of the page's
/// pixels is there. `seen` is how large Wabi's page was when it said the place;
/// until it says the next one, the surface keeps its distance from the edges.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn stands(place: &Place, seen: (i32, i32), now: (i32, i32), full: bool) -> ([i32; 4], f64) {
    let scale = if place.page_width > 0.0 && seen.0 > 0 { f64::from(seen.0) / place.page_width } else { 1.0 };
    if full {
        return ([0, 0, now.0, now.1], scale);
    }
    let at = |value: f64| (value * scale).round() as i32;
    let (left, top) = (at(place.left), at(place.top));
    let right = at(place.left + place.width) + now.0 - seen.0;
    let bottom = at(place.top + place.height) + now.1 - seen.1;
    ([left, top, (right - left).max(1), (bottom - top).max(1)], scale)
}

/// What Wabi covers, as left, top, right and bottom on the surface. Rather a pixel too much than a menu without its edge.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn cut_boxes(place: &Place, scale: f64) -> Vec<[i32; 4]> {
    let edge = |value: f64, start: f64| (value - start) * scale;
    place
        .cuts
        .iter()
        .map(|[left, top, width, height]| {
            let (x, y) = (edge(*left, place.left).floor() as i32, edge(*top, place.top).floor() as i32);
            let (right, bottom) = (edge(left + width, place.left).ceil() as i32, edge(top + height, place.top).ceil() as i32);
            [x, y, right.max(x), bottom.max(y)]
        })
        .collect()
}

/// A name in the folder that nothing has yet: `list.txt`, `list (1).txt`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn free_name(folder: &std::path::Path, wanted: &str) -> std::path::PathBuf {
    let name: String = wanted.chars().filter(|letter| !letter.is_control() && !matches!(letter, '/' | '\\')).collect();
    let name = match name.trim().trim_start_matches('.') {
        "" => "download",
        name => name,
    };
    let (stem, end) = match name.rsplit_once('.') {
        Some((stem, end)) if !stem.is_empty() => (stem, format!(".{end}")),
        _ => (name, String::new()),
    };
    let mut path = folder.join(format!("{stem}{end}"));
    let mut number = 1;
    while path.exists() {
        path = folder.join(format!("{stem} ({number}){end}"));
        number += 1;
    }
    path
}

/// Whether this app has it at all. The page shows no button without.
#[tauri::command]
pub fn discord_there() -> bool {
    surface::THERE
}

/// What shows it: `chromium`, `chromium-through-x11` (the person chose that for
/// Wayland), or the `system`'s own engine. That one is the weaker of the two, and
/// two answers say why it is that one: `chromium-after-restart` and `forbidden`.
#[tauri::command]
pub fn discord_engine() -> &'static str {
    surface::engine()
}

/// Wabi has just started again to show Discord better, and the person waits for it. Says so once.
#[tauri::command]
pub fn discord_was_waited_for() -> bool {
    #[cfg(target_os = "linux")]
    {
        crate::linux_window::just_changed()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Wayland only: from now on Wabi's window goes through X11, or no longer does.
#[tauri::command]
pub async fn discord_start_again(app: tauri::AppHandle, through_x11: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        crate::linux_window::go_through_x11(&app, through_x11)?;
        crate::updater::end_services(&app).await;
        app.restart();
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, through_x11);
        Err("Only on Linux".into())
    }
}

/// Commands that are not `async` run on the main thread, where windows live.
#[tauri::command]
pub fn discord_open(app: tauri::AppHandle, place: Place) -> Result<News, String> {
    #[cfg(target_os = "linux")]
    ground(&app, &place.ground);
    surface::open(&app, place)?;
    Ok(surface::news())
}

#[tauri::command]
pub fn discord_place(app: tauri::AppHandle, place: Place) {
    #[cfg(target_os = "linux")]
    ground(&app, &place.ground);
    #[cfg(not(target_os = "linux"))]
    let _ = app;
    surface::place(place);
}

#[tauri::command]
pub fn discord_hide() {
    surface::hide();
}

/// The window itself is painted first and the page over it, and at the edge of a
/// menu over Discord a line of the window can stay. In the desktop's color, which
/// is nearly white, it is seen; in Wabi's it isn't.
#[cfg(target_os = "linux")]
fn ground(app: &tauri::AppHandle, color: &str) {
    use gtk::{gdk, prelude::*};
    use tauri::Manager;
    thread_local! {
        static PAINT: gtk::CssProvider = gtk::CssProvider::new();
        static NOW: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
    }
    // Parsed first, so that nothing but a color gets into the style sheet.
    let Ok(wanted) = color.parse::<gdk::RGBA>() else { return };
    if NOW.with(|now| *now.borrow() == color) {
        return;
    }
    let part = |value: f64| (value * 255.0).round() as u8;
    let Some(Ok(window)) = app.get_webview_window("main").map(|main| main.gtk_window()) else { return };
    PAINT.with(|paint| {
        match paint.load_from_data(format!("window {{ background: rgb({}, {}, {}); }}", part(wanted.red()), part(wanted.green()), part(wanted.blue())).as_bytes()) {
            Ok(()) => window.style_context().add_provider(paint, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION),
            Err(error) => log::warn!("Wabi's window keeps the desktop's color: {error}"),
        }
    });
    NOW.with(|now| *now.borrow_mut() = color.to_string());
}

/// Gives back all the memory it took. The sign-in stays.
#[tauri::command]
pub fn discord_close() {
    surface::close();
}

#[tauri::command]
pub fn discord_again() {
    surface::again();
}

/// No microphone and no camera any more. Discord loads again, and the next call asks.
#[tauri::command]
pub fn discord_take_back() {
    surface::take_back();
}

/// What the person said to the question in `News::asks`.
#[tauri::command]
pub fn discord_answer(device: String, allow: bool) {
    surface::answer(&device, allow);
}

#[tauri::command]
pub fn discord_news() -> News {
    surface::news()
}

/// Wabi's page goes, and with it whoever said where the surface stands.
pub(crate) fn page_leaves() {
    surface::hide();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_title_says_how_much_is_unread() {
        for (title, wanted) in [
            ("Discord", (0, false)),
            ("(3) Discord | #general", (3, true)),
            ("(99+) Discord", (99, true)),
            ("• Discord | Friends", (0, true)),
            ("(new) room", (0, false)),
            ("", (0, false)),
        ] {
            assert_eq!(unread(title), wanted, "{title}");
        }
    }

    #[test]
    fn only_discord_itself_stays_in_the_surface() {
        assert!(is_discord("https://discord.com/login?redirect_to=%2Fapp"));
        for other in ["http://discord.com/app", "https://discord.com.evil.invalid/app", "https://a@discord.com/", "https://discord.com:444/", "https://example.com/discord.com", "tauri://localhost/", "about:blank", ""] {
            assert!(!is_discord(other), "{other}");
        }
    }

    #[test]
    fn the_surface_keeps_its_distance_from_the_edges() {
        let place = Place { left: 84.0, top: 36.0, width: 1000.0, height: 764.0, page_width: 1200.0, ..Place::default() };
        assert_eq!(stands(&place, (1200, 800), (1200, 800), false), ([84, 36, 1000, 764], 1.0));
        assert_eq!(stands(&place, (1200, 800), (1000, 700), false).0, [84, 36, 800, 664], "smaller, before the page said so");
        assert_eq!(stands(&place, (1800, 1200), (1800, 1200), false), ([126, 54, 1500, 1146], 1.5));
        assert_eq!(stands(&place, (1200, 800), (1920, 1080), true).0, [0, 0, 1920, 1080]);
        let covered = Place { cuts: vec![[90.0, 640.0, 200.5, 80.0]], ..place };
        assert_eq!(cut_boxes(&covered, 1.5), [[9, 906, 310, 1026]]);
    }

    #[test]
    fn a_link_goes_where_it_belongs() {
        for (url, way) in [
            ("https://discord.com/channels/1/2", Way::Here),
            ("https://discord.com/invite/abc", Way::Here),
            ("https://discord.com/terms", Way::Browser),
            ("https://discord.com/popout", Way::Window),
            ("https://example.com/popout", Way::Browser),
            ("https://support.discord.com/hc", Way::Browser),
            ("https://example.com/", Way::Browser),
            ("https://cdn.discordapp.com/attachments/1/2/list.zip?ex=1", Way::Download),
            ("https://cdn.discordapp.com/attachments/1/2/cat.PNG?ex=1", Way::Browser),
            ("https://cdn.discordapp.com.evil.invalid/attachments/1/2/list.zip", Way::Browser),
            ("tauri://localhost/channels/1", Way::Browser),
        ] {
            assert_eq!(way_of(url), way, "{url}");
        }
    }

    #[test]
    fn a_download_never_writes_over_a_file_or_leaves_the_folder() {
        let folder = std::env::temp_dir().join(format!("wabi-discord-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("list.txt"), "mine").unwrap();
        assert_eq!(free_name(&folder, "list.txt"), folder.join("list (1).txt"));
        assert_eq!(free_name(&folder, "../../.bashrc"), folder.join("bashrc"));
        assert_eq!(free_name(&folder, ".."), folder.join("download"));
        assert_eq!(free_name(&folder, "no end"), folder.join("no end"));
        std::fs::remove_dir_all(folder).unwrap();
    }
}
