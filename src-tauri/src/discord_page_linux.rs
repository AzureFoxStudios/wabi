//! The surface on Linux where Chromium can't stand in Wabi's window (Wayland, and
//! systems that forbid it its locks): a second WebKitGTK view over Wabi's.
//! It works the same on X11 and on Wayland, because GTK lays both into one
//! window instead of asking the desktop for a second one.
use super::{free_name, is_discord, unread, way_of, FileNews, News, Place, Way, FILE, NEWS, PRESSED, START, WANTED};
use gtk::{cairo, glib, prelude::*};
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use webkit2gtk::{
    CookieManagerExt, CookiePersistentStorage, DownloadExt, LoadEvent, NavigationPolicyDecision, NavigationPolicyDecisionExt, NavigationType, NetworkError, NotificationExt,
    NotificationPermissionRequest, PermissionRequestExt, PolicyDecisionExt, PolicyError, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt, SecurityOrigin, SettingsExt,
    URIRequestExt, WebContext, WebContextExt, WebView, WebViewExt, WebsiteDataManager, WebsiteDataManagerExt,
};

struct Surface {
    app: AppHandle,
    /// Holds the view, so that what Wabi covers can be left out of it.
    holder: gtk::Box,
    view: WebView,
    place: Rc<RefCell<Place>>,
    news: News,
}

thread_local! {
    /// GTK's things belong to the main thread, and so does this.
    static SURFACE: RefCell<Option<Surface>> = const { RefCell::new(None) };
}

/// Runs with the surface, if there is one. Never call GTK from inside where it
/// may call back: take what you need out first.
fn with<T>(run: impl FnOnce(&mut Surface) -> T) -> Option<T> {
    SURFACE.with(|surface| surface.try_borrow_mut().ok()?.as_mut().map(run))
}

fn parts() -> Option<(gtk::Box, WebView, Rc<RefCell<Place>>)> {
    with(|surface| (surface.holder.clone(), surface.view.clone(), surface.place.clone()))
}

fn tell(change: impl FnOnce(&mut News)) {
    let told = with(|surface| {
        let before = surface.news;
        change(&mut surface.news);
        (surface.news != before).then(|| (surface.app.clone(), surface.news))
    });
    if let Some(Some((app, news))) = told {
        say(&app, NEWS, news);
    }
}

fn say(app: &AppHandle, what: &str, news: impl serde::Serialize + Clone) {
    if let Err(error) = app.emit_to("main", what, news) {
        log::warn!("Wabi's page did not hear about Discord: {error}");
    }
}

pub fn news() -> News {
    with(|surface| surface.news).unwrap_or_default()
}

pub fn open(app: &AppHandle, place: Place) -> Result<(), String> {
    if parts().is_none() {
        let layer = layer(app)?;
        let surface = make(app, &layer, place.clone())?;
        let view = surface.view.clone();
        SURFACE.with(|slot| *slot.borrow_mut() = Some(surface));
        view.load_uri(START);
    }
    self::place(place);
    if let Some((holder, view, _)) = parts() {
        holder.show();
        view.grab_focus();
    }
    Ok(())
}

/// Wabi's view goes into a `GtkOverlay` the first time, so nobody who never
/// opens Discord has a window that is put together differently.
fn layer(app: &AppHandle) -> Result<gtk::Overlay, String> {
    let window = app.get_webview_window("main").ok_or("Main window unavailable")?;
    let column = window.default_vbox().map_err(|error| error.to_string())?;
    for child in column.children() {
        if let Ok(layer) = child.clone().downcast::<gtk::Overlay>() {
            return Ok(layer);
        }
        if child.is::<WebView>() {
            let at = column.child_position(&child);
            let layer = gtk::Overlay::new();
            column.remove(&child);
            layer.add(&child);
            column.pack_start(&layer, true, true, 0);
            column.reorder_child(&layer, at);
            layer.show();
            return Ok(layer);
        }
    }
    Err("Wabi's own view was not found in its window".into())
}

fn folder(path: PathBuf) -> Result<PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&path).map_err(|error| error.to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
    Ok(path)
}

fn make(app: &AppHandle, layer: &gtk::Overlay, place: Place) -> Result<Surface, String> {
    let data = folder(app.path().app_data_dir().map_err(|error| error.to_string())?.join("discord"))?;
    let cache = folder(app.path().app_cache_dir().map_err(|error| error.to_string())?.join("discord"))?;
    let manager = WebsiteDataManager::builder()
        .base_data_directory(data.to_string_lossy())
        .base_cache_directory(cache.to_string_lossy())
        .build();
    if let Some(cookies) = manager.cookie_manager() {
        cookies.set_persistent_storage(&data.join("cookies.sqlite").to_string_lossy(), CookiePersistentStorage::Sqlite);
    }
    let context = WebContext::builder().website_data_manager(&manager).build();
    context.set_spell_checking_enabled(true);
    // A yes to notifications is kept: WebKit asks for it again at every start.
    let may_notify = data.join("notifications");
    let kept = may_notify.clone();
    context.connect_initialize_notification_permissions(move |context| {
        if kept.exists() {
            context.initialize_notification_permissions(&[&SecurityOrigin::new("https", "discord.com", 0)], &[]);
        }
    });
    let downloads = app.path().download_dir().or_else(|_| app.path().home_dir()).map_err(|error| error.to_string())?;
    let told = app.clone();
    context.connect_download_started(move |_, download| {
        if !pressed_within(Duration::from_secs(30)) {
            log::info!("Discord may not use: a file nobody asked for");
            return download.cancel();
        }
        let whole = Rc::new(Cell::new(true));
        let broken = whole.clone();
        download.connect_failed(move |_, _| broken.set(false));
        let app = told.clone();
        // Comes after `failed` too.
        download.connect_finished(move |download| {
            let path = download.destination().and_then(|address| glib::filename_from_uri(&address).ok());
            if let Some(name) = path.and_then(|(path, _)| path.file_name().map(|name| name.to_string_lossy().into_owned())) {
                say(&app, FILE, FileNews { name, whole: whole.get() });
            }
        });
        let downloads = downloads.clone();
        download.connect_decide_destination(move |download, wanted| {
            let path = free_name(&downloads, wanted);
            match glib::filename_to_uri(&path, None) {
                Ok(address) => download.set_destination(&address),
                Err(error) => {
                    log::warn!("A download from Discord has no place: {error}");
                    download.cancel();
                }
            }
            true
        });
    });

    let view = WebView::builder().web_context(&context).build();
    if let Some(settings) = WebViewExt::settings(&view) {
        settings.set_enable_developer_extras(false);
    }
    // Discord's own ground, so that nothing flashes white before its first picture.
    view.set_background_color(&gtk::gdk::RGBA::new(0.11, 0.11, 0.12, 1.0));
    let holder = gtk::Box::new(gtk::Orientation::Vertical, 0);
    holder.pack_start(&view, true, true, 0);
    view.show();
    // Shown by `open`, once it stands in its place.
    holder.set_no_show_all(true);
    layer.add_overlay(&holder);

    let place = Rc::new(RefCell::new(place));
    leave_out_what_wabi_covers(&holder, &place);
    links(&view);
    let pressed = app.clone();
    view.connect_button_press_event(move |_, _| {
        LAST.set(Some(Instant::now()));
        say(&pressed, PRESSED, ());
        glib::Propagation::Proceed
    });
    view.connect_key_press_event(|_, key| {
        use gtk::gdk::keys::constants::{KP_Enter, Return};
        if [Return, KP_Enter].contains(&key.keyval()) {
            LAST.set(Some(Instant::now()));
        }
        glib::Propagation::Proceed
    });
    view.connect_title_notify(|view| {
        let (number, dot) = unread(view.title().as_deref().unwrap_or_default());
        tell(|news| (news.unread, news.dot) = (number, dot));
    });
    view.connect_load_changed(|_, event| {
        if event == LoadEvent::Committed {
            tell(|news| (news.ready, news.trouble) = (true, None));
        }
    });
    view.connect_load_failed(|_, _, address, error| {
        // Going somewhere else ends a load too, and that is no trouble.
        if !is_discord(address) || error.matches(NetworkError::Cancelled) || error.is::<PolicyError>() {
            return false;
        }
        log::warn!("Discord did not load: {error}");
        tell(|news| (news.ready, news.trouble) = (false, Some("line")));
        true
    });
    view.connect_web_process_terminated(|_, reason| {
        log::warn!("Discord's page stopped: {reason:?}");
        tell(|news| (news.ready, news.trouble) = (false, Some("stopped")));
    });
    view.connect_permission_request(move |view, request| {
        let asked_by_discord = view.uri().is_some_and(|address| is_discord(&address));
        if request.is::<NotificationPermissionRequest>() && asked_by_discord {
            if let Err(error) = std::fs::write(&may_notify, "yes") {
                log::warn!("Discord's yes to notifications was not kept: {error}");
            }
            request.allow();
        } else {
            // The clipboard too: WebKit doesn't say which frame wants it, and it may be a video's. Ctrl+V and the
            // right-click menu need no yes.
            request.deny();
        }
        true
    });
    let wanted = app.clone();
    view.connect_show_notification(move |_, note| {
        let app = wanted.clone();
        note.connect_clicked(move |_| {
            crate::desktop::show_main(&app);
            say(&app, WANTED, ());
        });
        // WebKit shows it itself.
        false
    });
    // A video over the whole screen takes the whole window while it lasts.
    let full = |on: bool| {
        move |view: &WebView| {
            if let Some(holder) = view.parent() {
                // Kept on the widget: the page goes on saying where the surface belongs.
                holder.set_widget_name(if on { FULL } else { "" });
                stand();
            }
            false
        }
    };
    view.connect_enter_fullscreen(full(true));
    view.connect_leave_fullscreen(full(false));
    Ok(Surface { app: app.clone(), holder, view, place, news: News { running: true, ..News::default() } })
}

const FULL: &str = "discord-full";

thread_local!(static LAST: Cell<Option<Instant>> = const { Cell::new(None) });

/// Somebody pressed something in Discord not long ago.
fn pressed_within(time: Duration) -> bool {
    LAST.get().is_some_and(|last| last.elapsed() < time)
}

/// Where links go. A page in the surface is always Discord's own; what it shows
/// inside itself (a video, a check that somebody is a person) is its own business.
fn links(view: &WebView) {
    view.connect_create(|view, action| {
        let address = action.request().and_then(|request| request.uri())?;
        match way_of(&address) {
            Way::Here => view.load_uri(&address),
            Way::Download => drop(view.download_uri(&address)),
            Way::Browser => to_browser(&address),
            Way::Nowhere => {}
        }
        None
    });
    view.connect_decide_policy(|_, decision, kind| {
        match kind {
            PolicyDecisionType::NavigationAction => {
                let Some(action) = decision.downcast_ref::<NavigationPolicyDecision>().and_then(|decision| decision.navigation_action()) else { return false };
                let Some(address) = action.request().and_then(|request| request.uri()) else { return false };
                if action.navigation_type() != NavigationType::LinkClicked || is_discord(&address) || !address.starts_with("http") {
                    return false;
                }
                decision.ignore();
                // A page can press its links itself.
                if pressed_within(Duration::from_secs(10)) {
                    LAST.set(None);
                    to_browser(&address);
                }
                true
            }
            PolicyDecisionType::Response => {
                let Some(answer) = decision.downcast_ref::<ResponsePolicyDecision>() else { return false };
                if answer.is_mime_type_supported() {
                    return false;
                }
                decision.download();
                true
            }
            _ => false,
        }
    });
    // The last lock: whatever way the window itself was sent elsewhere.
    view.connect_load_changed(|view, event| {
        if event != LoadEvent::Started && event != LoadEvent::Redirected {
            return;
        }
        let address = view.uri().unwrap_or_default();
        if address.is_empty() || address == "about:blank" || is_discord(&address) {
            return;
        }
        view.stop_loading();
        // One way out for one press.
        if pressed_within(Duration::from_secs(30)) {
            LAST.set(None);
            to_browser(&address);
        }
        view.load_uri(START);
    });
}

fn to_browser(address: &str) {
    if let Err(error) = crate::shell_commands::open_external_url(address.to_string()) {
        log::warn!("A link from Discord did not open: {error}");
    }
}

/// How many of GTK's pixels one of the page's is: the window's zoom.
fn scale(holder: &gtk::Box, place: &Place) -> f64 {
    let window = holder.parent().map_or(0, |layer| layer.allocated_width());
    if place.page_width > 0.0 && window > 0 { f64::from(window) / place.page_width } else { 1.0 }
}

/// The part of the surface that is Discord's: all of it but Wabi's menus, dialogs and calls.
fn own_region(holder: &gtk::Box, place: &Place) -> cairo::Region {
    let (width, height) = (holder.allocated_width(), holder.allocated_height());
    let region = cairo::Region::create_rectangle(&cairo::RectangleInt::new(0, 0, width, height));
    if holder.widget_name() == FULL {
        return region;
    }
    let scale = scale(holder, place);
    for [left, top, wide, high] in &place.cuts {
        let edge = |value: f64, start: f64| (value - start) * scale;
        let (x, y) = (edge(*left, place.left).floor() as i32, edge(*top, place.top).floor() as i32);
        let (right, bottom) = (edge(left + wide, place.left).ceil() as i32, edge(top + high, place.top).ceil() as i32);
        let _ = region.subtract_rectangle(&cairo::RectangleInt::new(x, y, (right - x).max(0), (bottom - y).max(0)));
    }
    region
}

fn leave_out_what_wabi_covers(holder: &gtk::Box, place: &Rc<RefCell<Place>>) {
    let place = place.clone();
    // Cut out, drawn and darkened in one go: GTK puts the clip back after every
    // handler, so one that only cuts would change nothing.
    holder.connect_draw(move |holder, pen| {
        let (region, dim) = {
            let place = place.borrow();
            (own_region(holder, &place), if holder.widget_name() == FULL { 0.0 } else { place.dim.clamp(0.0, 1.0) })
        };
        pen.add_region(&region);
        pen.clip();
        for child in holder.children() {
            holder.propagate_draw(&child, pen);
        }
        if dim > 0.0 {
            pen.set_source_rgba(0.0, 0.0, 0.0, dim);
            let _ = pen.paint();
        }
        glib::Propagation::Stop
    });
    // A new size comes with a new region.
    holder.connect_size_allocate(|_, _| {
        glib::idle_add_local_once(clicks);
    });
    holder.connect_map(|_| clicks());
}

/// Clicks on what is left out go to Wabi underneath.
fn clicks() {
    let Some((holder, _, place)) = parts() else { return };
    let Some(window) = holder.window() else { return };
    let place = place.borrow();
    let region = if place.dim > 0.0 && holder.widget_name() != FULL { cairo::Region::create() } else { own_region(&holder, &place) };
    window.input_shape_combine_region(&region, 0, 0);
}

pub fn place(place: Place) {
    let Some((_, _, kept)) = parts() else { return };
    if *kept.borrow() == place {
        return;
    }
    *kept.borrow_mut() = place;
    stand();
}

fn stand() {
    let Some((holder, view, place)) = parts() else { return };
    let Some(layer) = holder.parent() else { return };
    let place = place.borrow().clone();
    let (wide, high) = (layer.allocated_width(), layer.allocated_height());
    let scale = scale(&holder, &place);
    // Margins on all four sides: while the window is being resized the surface
    // keeps its distance from the edges until the page says the new place.
    let edges = if holder.widget_name() == FULL {
        [0; 4]
    } else {
        let at = |value: f64| (value * scale).round() as i32;
        [at(place.left), at(place.top), wide - at(place.left + place.width), high - at(place.top + place.height)]
    };
    let [start, top, end, bottom] = edges.map(|edge| edge.clamp(0, i32::from(i16::MAX)));
    holder.set_margin_start(start);
    holder.set_margin_top(top);
    holder.set_margin_end(end);
    holder.set_margin_bottom(bottom);
    if (view.zoom_level() - scale).abs() > 0.01 {
        view.set_zoom_level(scale);
    }
    clicks();
    layer.queue_draw();
    // And once more when it has settled: on Wayland the last picture of a window
    // that slides in may miss a few lines of what Wabi has painted under it.
    thread_local!(static LAST: std::cell::Cell<u32> = const { std::cell::Cell::new(0) });
    let turn = LAST.get().wrapping_add(1);
    LAST.set(turn);
    glib::timeout_add_local_once(std::time::Duration::from_millis(150), move || {
        if LAST.get() == turn {
            layer.queue_draw();
        }
    });
}

pub fn hide() {
    let Some((holder, _, _)) = parts() else { return };
    let layer = holder.parent().and_then(|layer| layer.downcast::<gtk::Overlay>().ok());
    holder.hide();
    // The keyboard goes back to Wabi.
    if let Some(own) = layer.and_then(|layer| layer.child()) {
        own.grab_focus();
    }
}

pub fn close() {
    hide();
    let Some(surface) = SURFACE.with(|slot| slot.borrow_mut().take()) else { return };
    // SAFETY: nothing else holds the view; the signals on it go with it.
    unsafe {
        surface.view.destroy();
        surface.holder.destroy();
    }
    say(&surface.app, NEWS, News::default());
}

pub fn again() {
    let Some((_, view, _)) = parts() else { return };
    tell(|news| (news.ready, news.trouble) = (false, None));
    view.load_uri(START);
}
