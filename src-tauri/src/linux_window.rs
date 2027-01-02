//! Linux: which system draws the window, and who draws its frame.
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
};
use tauri::{Manager, WebviewWindow};

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

fn system(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// Whether the window will be a Wayland one. GTK takes the first backend that
/// works; a list led by x11 is an X11 window on a Wayland session.
pub(crate) fn draws_on_wayland(env: Env) -> bool {
    let session =
        env("WAYLAND_DISPLAY").is_some() || env("XDG_SESSION_TYPE").as_deref() == Some("wayland");
    session && env("GDK_BACKEND").is_none_or(|backends| backends.split(',').next() != Some("x11"))
}

/// The start script of an AppImage chose X11 until Tauri's bundler 2.10 left
/// the line out. The AppImage brings libraries of its own, and nobody has tried
/// those with Wayland on real desktops yet. Unpacked, only APPDIR is set.
fn appimage_needs_x11(env: Env) -> bool {
    (env("APPIMAGE").is_some() || env("APPDIR").is_some()) && env("GDK_BACKEND").is_none()
}

/// Call first in `run()`, before GTK or any thread exists.
pub fn choose_backend(identifier: &str) {
    // Wabi started itself again, and this is what the one before had chosen.
    if is_through_x11() {
        std::env::remove_var("GDK_BACKEND");
    }
    if appimage_needs_x11(&system) {
        std::env::set_var("GDK_BACKEND", "x11");
    } else if could_go_through_x11() && data_folder(identifier).is_some_and(|folder| wants_x11(&folder)) {
        std::env::set_var("GDK_BACKEND", THROUGH_X11);
    }
}

// On Wayland no program can put a window into another one's, so there Discord's
// page can't stand in Wabi's in Chromium. Through X11 it can, and every Wayland
// desktop has that for older programs. The person chooses it (`DiscordStage`),
// and Wabi starts once more.

/// Written like this only here, so Wabi knows its own choice from somebody else's.
/// Wayland is still tried if X11 doesn't answer.
const THROUGH_X11: &str = "x11,wayland";
/// In the app's data folder. `new`: chosen, and not tried yet. `trying`: a start
/// with it that nobody has pressed into. `seen`: somebody did, so it works. The
/// number behind it counts the starts since then that nobody pressed into.
const CHOICE: &str = "window-through-x11";
static TRYING: AtomicBool = AtomicBool::new(false);
static CHANGED: AtomicBool = AtomicBool::new(false);

pub fn is_through_x11() -> bool {
    system("GDK_BACKEND").as_deref() == Some(THROUGH_X11)
}

pub fn could_go_through_x11() -> bool {
    draws_on_wayland(&system) && system("GDK_BACKEND").is_none() && x11_answers()
}

/// Asked before GTK is told to go there: if it fell back to Wayland by itself,
/// the window would have two title bars.
fn x11_answers() -> bool {
    if system("DISPLAY").is_none_or(|name| name.is_empty()) {
        return false;
    }
    let Ok(xlib) = x11_dl::xlib::Xlib::open() else { return false };
    // SAFETY: a connection of its own, closed again at once. Null means the one in DISPLAY.
    unsafe {
        let display = (xlib.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return false;
        }
        (xlib.XCloseDisplay)(display);
    }
    true
}

/// Tauri's `app_data_dir`, before there is an app to ask.
fn data_folder(identifier: &str) -> Option<PathBuf> {
    let base = system("XDG_DATA_HOME").map(PathBuf::from).filter(|path| path.is_absolute()).or_else(|| Some(PathBuf::from(system("HOME")?).join(".local/share")))?;
    Some(base.join(identifier))
}

/// A window that never came up must not keep anybody out: the start after one
/// that nobody pressed into is the usual one again. Once it has worked it takes
/// three of those, because Wabi may also have started with the computer.
fn wants_x11(folder: &Path) -> bool {
    let path = folder.join(CHOICE);
    let said = std::fs::read_to_string(&path).unwrap_or_default();
    let unseen = said.trim().strip_prefix("seen").map(|count| count.trim().parse().unwrap_or(0));
    match said.trim() {
        _ if unseen.is_some_and(|count: u8| count < 3) => {
            let _ = std::fs::write(&path, format!("seen {}", unseen.unwrap_or(0) + 1));
            TRYING.store(true, Ordering::Relaxed);
            true
        }
        "new" if std::fs::write(&path, "trying").is_ok() => {
            TRYING.store(true, Ordering::Relaxed);
            CHANGED.store(true, Ordering::Relaxed);
            true
        }
        "" => false,
        _ => {
            let _ = std::fs::remove_file(path);
            false
        }
    }
}

pub fn go_through_x11(app: &tauri::AppHandle, on: bool) -> Result<(), String> {
    let folder = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let path = folder.join(CHOICE);
    if on {
        return std::fs::create_dir_all(&folder).and_then(|()| std::fs::write(path, "new")).map_err(|error| error.to_string());
    }
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

/// Once, in the start after the choice.
pub fn just_changed() -> bool {
    CHANGED.swap(false, Ordering::Relaxed)
}

/// Somebody pressed into the window, so it is there and can be seen.
pub fn somebody_sees_it() {
    if !TRYING.swap(false, Ordering::Relaxed) {
        return;
    }
    let Some(folder) = APP.get().and_then(|app| app.path().app_data_dir().ok()) else { return };
    if let Err(error) = std::fs::write(folder.join(CHOICE), "seen") {
        log::warn!("The choice for X11 was not kept: {error}");
    }
}

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Waits for the first press into the main window, when it has to prove itself.
pub fn watch_the_first_press(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::*;
    if !TRYING.load(Ordering::Relaxed) {
        return Ok(());
    }
    let _ = APP.set(window.app_handle().clone());
    let press = gtk::GestureMultiPress::new(&window.gtk_window()?);
    press.set_propagation_phase(gtk::PropagationPhase::Capture);
    press.set_button(0);
    press.connect_pressed(|_, _, _, _| somebody_sees_it());
    // It lives as long as the window.
    std::mem::forget(press);
    Ok(())
}

/// Opens a link in the program for it, which gets none of our choice:
/// it would draw its own windows through X11 too.
pub fn open_outside(what: &str) -> Result<(), String> {
    if !is_through_x11() {
        return open::that_detached(what).map_err(|error| error.to_string());
    }
    use std::{os::unix::process::CommandExt, process::Stdio};
    let mut trouble = String::from("Nothing here opens links");
    for mut command in open::commands(what) {
        command.env_remove("GDK_BACKEND").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        match command.spawn() {
            Ok(mut opener) => {
                std::thread::spawn(move || opener.wait());
                return Ok(());
            }
            Err(error) => trouble = error.to_string(),
        }
    }
    Err(trouble)
}

/// Whether a new window has to begin without decorations and get its title bar
/// from `show_title_bar`. On Wayland that is how tao is asked for GTK's frame.
/// Otherwise KDE draws one of its own, GTK 3 cannot take that back once Wabi's
/// title bar is there, and the window keeps two.
pub fn begins_bare() -> bool {
    draws_on_wayland(&system)
}

pub fn start_with_gtk_frame(config: &mut tauri::Config) {
    for window in config
        .app
        .windows
        .iter_mut()
        .filter(|window| window.label == "main")
    {
        window.decorations = window.decorations && !begins_bare();
    }
}

/// The main window has this until Wabi's own title bar is there, and for good
/// if the page never comes up: without one it could not be moved or closed.
/// A panel in a window of its own keeps it. Call on the main thread.
pub fn show_title_bar(window: &WebviewWindow) -> tauri::Result<()> {
    let filled = fill_title_bar(window);
    // Whatever happened there: until this the window has no frame at all. It is also needed when
    // GTK chose X11 in spite of the signs, where tao has no place for a title bar.
    window.set_decorations(true)?;
    filled
}

fn fill_title_bar(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::*;
    // tao's empty place for a title bar. X11 windows have none.
    let place = window
        .gtk_window()?
        .titlebar()
        .and_then(|bar| bar.downcast::<gtk::EventBox>().ok())
        .filter(|bar| bar.child().is_none());
    if let Some(place) = place {
        let header = gtk::HeaderBar::builder()
            .show_close_button(true)
            .decoration_layout("menu:minimize,maximize,close")
            .title(window.title()?)
            .build();
        place.add(&header);
        place.show_all();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with(vars: &[(&str, &str)], ask: fn(Env) -> bool) -> bool {
        ask(&|name| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
        })
    }

    #[test]
    fn an_x11_window_on_a_wayland_session_is_x11() {
        let wayland = ("WAYLAND_DISPLAY", "wayland-0");
        assert!(with(&[wayland], draws_on_wayland));
        assert!(with(&[("XDG_SESSION_TYPE", "wayland")], draws_on_wayland));
        assert!(with(
            &[wayland, ("GDK_BACKEND", "wayland,x11")],
            draws_on_wayland
        ));
        assert!(!with(&[wayland, ("GDK_BACKEND", "x11")], draws_on_wayland));
        assert!(!with(
            &[wayland, ("GDK_BACKEND", "x11,wayland")],
            draws_on_wayland
        ));
        assert!(!with(&[("DISPLAY", ":0")], draws_on_wayland));
    }

    #[test]
    fn a_choice_that_never_came_up_is_taken_back() {
        let folder = std::env::temp_dir().join(format!("wabi-x11-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join(CHOICE);
        assert!(!wants_x11(&folder));
        std::fs::write(&path, "new").unwrap();
        assert!(wants_x11(&folder) && just_changed() && !just_changed());
        // Nobody pressed into it.
        assert!(!wants_x11(&folder) && !path.exists());
        std::fs::write(&path, "seen").unwrap();
        for start in 1..=3 {
            assert!(wants_x11(&folder), "start {start} that nobody pressed into");
        }
        assert!(!wants_x11(&folder) && !path.exists(), "a window that stopped coming up keeps nobody out either");
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn only_an_appimage_without_a_choice_is_sent_to_x11() {
        let image = ("APPIMAGE", "/home/someone/Wabi.AppImage");
        assert!(with(&[image], appimage_needs_x11));
        assert!(with(
            &[("APPDIR", "/home/someone/squashfs-root")],
            appimage_needs_x11
        ));
        assert!(!with(
            &[image, ("GDK_BACKEND", "wayland")],
            appimage_needs_x11
        ));
        assert!(!with(
            &[("WAYLAND_DISPLAY", "wayland-0")],
            appimage_needs_x11
        ));
    }
}
