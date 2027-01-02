//! Linux: which system draws the window, and who draws its frame.
use tauri::WebviewWindow;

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
pub fn choose_backend() {
    if appimage_needs_x11(&system) {
        std::env::set_var("GDK_BACKEND", "x11");
    }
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
/// A panel's window with a page of its own (`/detached`) keeps it. Call on the main thread.
pub fn show_title_bar(window: &WebviewWindow) -> tauri::Result<()> {
    let filled = fill_title_bar(window);
    // Whatever happened there: until this the window has no frame at all. It is also needed when
    // GTK chose X11 in spite of the signs, where tao has no place for a title bar.
    window.set_decorations(true)?;
    filled
}

/// The smallest size of a window, as a wish of the page in it. Said of the window itself, GTK counts its
/// own frame and the shadow around it in on Wayland, and the page got 52 thinner and 99 lower than
/// written. Call on the main thread.
pub fn hold_smallest(window: &WebviewWindow, (width, height): (f64, f64)) -> tauri::Result<()> {
    use gtk::prelude::WidgetExt;
    window.default_vbox()?.set_size_request(width as i32, height as i32);
    Ok(())
}

/// Now and then GTK moves a window into the corner of the screen right after it came up, although it was
/// put somewhere else before (18 of 120 times, with KDE's and with Mint's window manager). It goes back then.
pub fn hold_place(window: &WebviewWindow, place: tauri::PhysicalPosition<i32>) {
    let (since, held) = (std::time::Instant::now(), window.clone());
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Moved(at) if strayed(*at, place, since.elapsed())) {
            if let Err(error) = held.set_position(place) {
                log::warn!("A window stays in the corner of the screen: {error}");
            }
        }
    });
}

/// Only at first: after that it is a person who moves it.
fn strayed(at: tauri::PhysicalPosition<i32>, place: tauri::PhysicalPosition<i32>, after: std::time::Duration) -> bool {
    (at.x, at.y) == (0, 0) && at != place && after < std::time::Duration::from_secs(1)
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
    fn a_window_that_comes_up_in_the_corner_goes_back_and_one_that_is_moved_does_not() {
        let at = tauri::PhysicalPosition::new;
        let ms = std::time::Duration::from_millis;
        assert!(strayed(at(0, 0), at(90, 70), ms(40)));
        assert!(!strayed(at(90, 70), at(90, 70), ms(40)));
        assert!(!strayed(at(0, 0), at(0, 0), ms(40)), "it was there last");
        assert!(!strayed(at(0, 0), at(90, 70), ms(1_500)), "somebody put it there");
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
