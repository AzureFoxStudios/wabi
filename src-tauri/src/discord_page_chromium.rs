//! The surface on Linux under X11: Discord's page in Chromium. Chromium runs as
//! a program of its own (`discord-page/main.js`), and its window is put into
//! Wabi's as a child, in a frame that is cut out where Wabi covers it. When it
//! ends, all of its memory is back. Wayland has no way to put one program's
//! window into another's; there `discord_page_linux.rs` does the work.
use super::{cut_boxes, discord_engine as engine, stands, unread, way_of, FileNews, News, Place, Way, FILE, NEWS, PRESSED, START, WANTED};
use gtk::{cairo, gdk, glib, prelude::*};
use serde::Deserialize;
use std::{
    cell::RefCell,
    io::{BufRead, BufReader, Write},
    os::unix::process::CommandExt,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use x11_dl::xlib;

/// What the helper says. Each line has one of these.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Said {
    window: Option<u32>,
    up: bool,
    title: Option<String>,
    trouble: Option<String>,
    link: Option<String>,
    /// What Discord wanted to use and may not, by Chromium's name for it. For the log, when something doesn't work.
    refused: Option<String>,
    /// Why the person's yes or no is not in its file.
    unkept: Option<String>,
    /// A file that lies in the downloads folder now, or didn't make it.
    file: Option<FileNews>,
    pressed: bool,
    /// Discord went to another of its rooms.
    moved: bool,
    /// The person lets it use the microphone or the camera.
    allowed: Option<bool>,
    /// A video takes the whole window.
    full: Option<bool>,
}

struct Surface {
    app: AppHandle,
    /// Counts up, so that the last words of a helper that was ended are not taken for the next one's.
    turn: u32,
    window: gtk::ApplicationWindow,
    /// Wabi's own page, which the place is measured in.
    wabi: gtk::Widget,
    frame: gdk::Window,
    orders: Option<ChildStdin>,
    /// Chromium's window.
    page: Option<xlib::Window>,
    fetching: Option<tauri::async_runtime::JoinHandle<()>>,
    place: Place,
    /// How large Wabi's page was when it said the place.
    seen: (i32, i32),
    zoom: f64,
    front: bool,
    /// The keyboard was in Discord when it was last in front.
    typing: bool,
    /// When somebody last did something with it here.
    touched: Instant,
    full: bool,
    news: News,
}

thread_local! {
    /// GTK's things belong to the main thread, and so does this.
    static SURFACE: RefCell<Option<Surface>> = const { RefCell::new(None) };
    static TURN: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    static WATCHED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static XLIB: Option<xlib::Xlib> = xlib::Xlib::open().inspect_err(|error| log::warn!("No Xlib for Discord's page: {error}")).ok();
}

/// The helper that runs, or is on its way out.
static HELPER: Mutex<Option<Arc<Mutex<Child>>>> = Mutex::new(None);

fn lock<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(PoisonError::into_inner)
}

fn helper() -> Option<Arc<Mutex<Child>>> {
    lock(&HELPER).clone()
}

/// Never call GTK in here where it may call back.
fn with<T>(run: impl FnOnce(&mut Surface) -> T) -> Option<T> {
    SURFACE.with(|surface| surface.try_borrow_mut().ok()?.as_mut().map(run))
}

/// Under X11, and where Chromium may lock its pages in.
pub fn possible() -> bool {
    gdk::Display::default().is_some_and(|display| display.is::<gdkx11::X11Display>()) && engine::possible() && XLIB.with(|xlib| xlib.is_some())
}

/// Talks to the X server. A window over there can be gone at any moment, and
/// GDK ends the whole app on an error nobody expected.
fn x11(run: impl FnOnce(&xlib::Xlib, *mut xlib::Display)) {
    let Some(display) = gdk::Display::default().and_then(|display| display.downcast::<gdkx11::X11Display>().ok()) else { return };
    display.error_trap_push();
    XLIB.with(|xlib| {
        if let Some(xlib) = xlib {
            // SAFETY: GDK's own connection, used on the main thread like everything here.
            let raw = unsafe { gdkx11::ffi::gdk_x11_display_get_xdisplay(glib::translate::ToGlibPtr::to_glib_none(&display).0) };
            run(xlib, raw.cast());
        }
    });
    display.error_trap_pop_ignored();
}

fn xid(window: &gdk::Window) -> xlib::Window {
    window.clone().downcast::<gdkx11::X11Window>().map_or(0, |window| window.xid())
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

fn order(what: serde_json::Value) {
    with(|surface| {
        if let Some(orders) = &mut surface.orders {
            if let Err(error) = writeln!(orders, "{what}") {
                log::warn!("Discord's page does not listen any more: {error}");
            }
        }
    });
}

pub fn news() -> News {
    with(|surface| surface.news).unwrap_or_default()
}

pub fn open(app: &AppHandle, place: Place) -> Result<(), String> {
    if with(|_| ()).is_none() {
        let surface = make(app, place.clone())?;
        SURFACE.with(|slot| *slot.borrow_mut() = Some(surface));
        begin();
    }
    with(|surface| (surface.front, surface.typing, surface.touched) = (true, true, Instant::now()));
    self::place(place);
    show();
    Ok(())
}

fn make(app: &AppHandle, place: Place) -> Result<Surface, String> {
    let main = app.get_webview_window("main").ok_or("Main window unavailable")?;
    let window = main.gtk_window().map_err(|error| error.to_string())?;
    let column = main.default_vbox().map_err(|error| error.to_string())?;
    let wabi = column.children().into_iter().find(|child| child.is::<webkit2gtk::WebView>()).ok_or("Wabi's own view was not found in its window")?;
    let top = window.window().ok_or("Wabi's window is not there yet")?;
    let frame = gdk::Window::new(
        Some(&top),
        &gdk::WindowAttr { window_type: gdk::WindowType::Child, wclass: gdk::WindowWindowClass::InputOutput, width: 1, height: 1, x: Some(0), y: Some(0), ..Default::default() },
    );
    if !frame.ensure_native() {
        return Err("Wabi's window takes no other window in".into());
    }
    // Discord's own ground, so that nothing flashes white before its first picture.
    let number = xid(&frame);
    x11(|xlib, display| {
        // SAFETY: the window made above.
        unsafe { (xlib.XSetWindowBackground)(display, number, 0xff1c_1c1f) };
    });
    watch(&window, &wabi);
    let turn = TURN.get().wrapping_add(1);
    TURN.set(turn);
    Ok(Surface {
        app: app.clone(), turn, window, wabi, frame, orders: None, page: None, fetching: None, place, seen: (0, 0), zoom: 1.0,
        front: true, typing: true, touched: Instant::now(), full: false, news: News { running: true, ..News::default() },
    })
}

/// Once: what the window does stays the same when Discord is closed and opened again.
fn watch(window: &gtk::ApplicationWindow, wabi: &gtk::Widget) {
    if WATCHED.replace(true) {
        return;
    }
    // While the window is being resized the surface keeps its distance from the
    // edges until the page says the new place.
    wabi.connect_size_allocate(|_, _| {
        glib::idle_add_local_once(stand);
    });
    window.connect_configure_event(|_, _| {
        glib::idle_add_local_once(says_where);
        false
    });
    // A press into Wabi takes the keyboard back. The desktop knows nothing of
    // this: for it one window had it all along.
    wabi.connect_button_press_event(|_, _| {
        give_keys_back();
        glib::Propagation::Proceed
    });
    files_let_go(wabi);
    // Coming back from another program, it is where it was.
    window.connect_focus_in_event(|_, _| {
        glib::idle_add_local_once(|| {
            if with(|surface| surface.front && surface.typing).unwrap_or(false) {
                take_keys();
            }
        });
        soon_over_wabi();
        glib::Propagation::Proceed
    });
    window.connect_focus_out_event(|_, _| {
        soon_over_wabi();
        glib::Propagation::Proceed
    });
}

/// A dialog that opens takes the keyboard from Wabi, and may come up a moment later than that.
fn soon_over_wabi() {
    for wait in [0, 250, 1000] {
        glib::timeout_add_local_once(Duration::from_millis(wait), dialogs_over_wabi);
    }
}

/// The dialog that picks a file for Discord says it belongs to Chromium's window. That one stands inside of Wabi's and
/// the desktop doesn't know it, so a press on Wabi would bury the dialog, and as long as it is open Discord takes no
/// press at all. So it is told that it belongs to Wabi's window, and stays above it.
fn dialogs_over_wabi() {
    let Some((Some(page), Some(top))) = with(|surface| (surface.page, surface.window.window())) else { return };
    let top = xid(&top);
    x11(|xlib, display| {
        // SAFETY: numbers of our own to write into, and a list that is freed again. A window that is gone by now is an
        // error the trap around this takes.
        unsafe {
            let list = (xlib.XInternAtom)(display, c"_NET_CLIENT_LIST".as_ptr(), xlib::False);
            let (mut kind, mut format, mut count, mut rest, mut data) = (0, 0, 0, 0, std::ptr::null_mut());
            let root = (xlib.XDefaultRootWindow)(display);
            let answer = (xlib.XGetWindowProperty)(display, root, list, 0, 4096, xlib::False, xlib::XA_WINDOW, &mut kind, &mut format, &mut count, &mut rest, &mut data);
            if answer != i32::from(xlib::Success) || data.is_null() {
                return;
            }
            if format == 32 {
                for &window in std::slice::from_raw_parts(data.cast::<xlib::Window>(), count as usize) {
                    let mut owner = 0;
                    if (xlib.XGetTransientForHint)(display, window, &mut owner) != 0 && owner == page {
                        (xlib.XSetTransientForHint)(display, window, top);
                    }
                }
            }
            (xlib.XFree)(data.cast());
        }
    });
}

/// For the desktop there is one window, so a file that is let go over Discord
/// comes here. What lands beside it stays Wabi's.
fn files_let_go(wabi: &gtk::Widget) {
    /// Where that is on Discord's page, in its own pixels.
    fn over(x: i32, y: i32) -> Option<(f64, f64)> {
        with(|surface| {
            let ([left, top, wide, high], scale) = measure(surface);
            let (dx, dy) = surface.wabi.translate_coordinates(&surface.window, 0, 0).unwrap_or_default();
            let (x, y) = (x + dx - left, y + dy - top);
            let inside = surface.front && surface.news.ready && surface.place.dim <= 0.0 && x >= 0 && y >= 0 && x < wide && y < high;
            // A menu of Wabi's that lies over it takes its own.
            let covered = !surface.full && cut_boxes(&surface.place, scale).iter().any(|[left, top, right, bottom]| x >= *left && y >= *top && x < *right && y < *bottom);
            (inside && !covered).then(|| (f64::from(x) / scale, f64::from(y) / scale))
        })
        .flatten()
    }
    fn files(context: &gdk::DragContext) -> Option<gdk::Atom> {
        let list = gdk::Atom::intern("text/uri-list");
        context.list_targets().contains(&list).then_some(list)
    }
    thread_local!(static ASKED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });
    wabi.connect_drag_motion(|_, context, x, y, time| {
        let ours = over(x, y).is_some() && files(context).is_some();
        if ours {
            context.drag_status(gdk::DragAction::COPY, time);
        }
        ours
    });
    wabi.connect_drag_drop(|wabi, context, x, y, time| {
        let Some(list) = over(x, y).and_then(|_| files(context)) else { return false };
        ASKED.set(true);
        wabi.drag_get_data(context, &list, time);
        true
    });
    wabi.connect_drag_data_received(|wabi, context, x, y, data, _, time| {
        if !ASKED.replace(false) {
            return;
        }
        // Wabi's own page must not take it a second time.
        wabi.stop_signal_emission_by_name("drag-data-received");
        let files: Vec<_> = data.uris().iter().filter_map(|address| glib::filename_from_uri(address).ok()).map(|(path, _)| path.to_string_lossy().into_owned()).collect();
        context.drag_finish(!files.is_empty(), false, time);
        if let Some((x, y)) = over(x, y).filter(|_| !files.is_empty()) {
            order(serde_json::json!({ "drop": { "files": files, "x": x, "y": y } }));
        }
    });
}

fn folder(path: PathBuf) -> Result<PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&path).map_err(|error| error.to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
    Ok(path)
}

/// Starts the helper, and fetches Chromium first if it isn't here yet.
fn begin() {
    let Some((app, turn)) = with(|surface| (surface.app.clone(), surface.turn)) else { return };
    let home = match app.path().app_data_dir().map_err(|error| error.to_string()).and_then(|data| folder(data.join("discord-engine"))) {
        Ok(home) => home,
        Err(error) => return trouble(turn, "stopped", &error),
    };
    if let Some(program) = engine::ready(&home) {
        if let Err(error) = start(&app, turn, program) {
            trouble(turn, "stopped", &error);
        }
        return;
    }
    tell(|news| (news.fetching, news.trouble) = (Some(0), None));
    let fetching = tauri::async_runtime::spawn(async move {
        let fetched = engine::fetch(&home, |part| {
            glib::MainContext::default().invoke(move || {
                if current(turn) {
                    tell(|news| news.fetching = Some(part));
                }
            });
        })
        .await;
        glib::MainContext::default().invoke(move || match fetched {
            Ok(()) if current(turn) => {
                tell(|news| news.fetching = None);
                begin();
            }
            Ok(()) => {}
            Err(error) => trouble(turn, "line", &error),
        });
    });
    with(|surface| surface.fetching = Some(fetching));
}

fn current(turn: u32) -> bool {
    with(|surface| surface.turn == turn).unwrap_or(false)
}

fn trouble(turn: u32, what: &'static str, why: &str) {
    log::warn!("Discord's page: {why}");
    if current(turn) {
        tell(|news| (news.ready, news.fetching, news.trouble) = (false, None, Some(what)));
    }
}

const FILES: [(&str, &str); 3] = [
    ("main.js", include_str!("../discord-page/main.js")),
    ("package.json", include_str!("../discord-page/package.json")),
    ("pick.html", include_str!("../discord-page/pick.html")),
];

fn start(app: &AppHandle, turn: u32, program: PathBuf) -> Result<(), String> {
    let words = |error: std::io::Error| error.to_string();
    // Two at once would be in the same folder, and the second one couldn't read the sign-in.
    if let Some(old) = helper() {
        end(&old, 0);
    }
    let data = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let page = folder(data.join("discord-page"))?;
    for (name, text) in FILES {
        std::fs::write(page.join(name), text).map_err(words)?;
    }
    let told = serde_json::json!({
        // Beside WebKit's, not in it: the two can't read each other's.
        "folder": folder(data.join("discord-chromium"))?,
        "downloads": app.path().download_dir().or_else(|_| app.path().home_dir()).map_err(|error| error.to_string())?,
        "start": START,
    });
    let mut helper = Command::new(program)
        .arg("--ozone-platform=x11")
        .arg(page)
        .arg(told.to_string())
        // Set, it would be a bare Node and no browser.
        .env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // A group of its own: nothing it ends by mistake is Wabi's or the desktop's. It still ends with Wabi, because
        // then nobody holds its stdin any more.
        .process_group(0)
        .spawn()
        .map_err(words)?;
    let heard = helper.stdout.take().ok_or("the helper has no voice")?;
    let orders = helper.stdin.take();
    let helper = Arc::new(Mutex::new(helper));
    *lock(&HELPER) = Some(helper.clone());
    with(|surface| surface.orders = orders);
    std::thread::spawn(move || {
        for line in BufReader::new(heard).lines().map_while(Result::ok) {
            // Chromium itself may write there too.
            let Ok(said) = serde_json::from_str::<Said>(&line) else { continue };
            glib::MainContext::default().invoke(move || {
                if current(turn) {
                    hear(said);
                }
            });
        }
        end(&helper, 30);
        glib::MainContext::default().invoke(move || {
            if current(turn) {
                with(|surface| (surface.page, surface.orders) = (None, None));
                trouble(turn, "stopped", "the helper ended");
                show();
            }
        });
    });
    Ok(())
}

/// It ends by itself when nobody talks to it any more. One that hangs doesn't, and would keep a call and the microphone
/// with it, so it gets this many tenths of a second.
fn end(helper: &Mutex<Child>, patience: u32) {
    for _ in 0..patience {
        if matches!(lock(helper).try_wait(), Ok(Some(_)) | Err(_)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let mut helper = lock(helper);
    let _ = helper.kill();
    let _ = helper.wait();
}

/// Wabi quits. Comes back when the helper is gone; never on the main thread.
pub fn quit(app: &AppHandle) {
    let Some(helper) = helper() else { return };
    let _ = app.run_on_main_thread(|| {
        // Only its orders. Wabi's window may be gone already, and nothing here may touch it any more.
        if let Some(mut surface) = SURFACE.with(|slot| slot.borrow_mut().take()) {
            drop(surface.orders.take());
            std::mem::forget(surface);
        }
    });
    end(&helper, 30);
}

fn hear(said: Said) {
    if let Some(window) = said.window {
        let window = xlib::Window::from(window);
        let frame = with(|surface| {
            surface.page = Some(window);
            xid(&surface.frame)
        });
        x11(|xlib, display| {
            // SAFETY: two windows by number. If one is gone, the trap around this takes the error.
            unsafe { (xlib.XReparentWindow)(display, window, frame.unwrap_or_default(), 0, 0) };
        });
        stand();
        show();
    }
    if said.up {
        with(|surface| surface.touched = Instant::now());
        tell(|news| (news.ready, news.trouble) = (true, None));
        show();
    }
    if let Some(title) = said.title {
        let (number, dot) = unread(&title);
        tell(|news| (news.unread, news.dot) = (number, dot));
    }
    if let Some(what) = said.trouble {
        tell(|news| (news.ready, news.trouble) = (false, Some(if what == "line" { "line" } else { "stopped" })));
    }
    if let Some(address) = said.link {
        match way_of(&address) {
            Way::Here => order(serde_json::json!({ "go": address })),
            Way::Download => order(serde_json::json!({ "download": address })),
            Way::Window => {}
            Way::Browser => {
                if let Err(error) = crate::shell_commands::open_external_url(address) {
                    log::warn!("A link from Discord did not open: {error}");
                }
            }
        }
    }
    if let Some(file) = said.file {
        if let Some(app) = with(|surface| surface.app.clone()) {
            say(&app, FILE, file);
        }
    }
    if let Some(what) = said.refused {
        log::info!("Discord may not use: {what}");
    }
    if let Some(why) = said.unkept {
        log::warn!("The answer for Discord's microphone is not kept: {why}");
    }
    if said.pressed {
        if let Some(app) = with(|surface| {
            (surface.typing, surface.touched) = (true, Instant::now());
            surface.app.clone()
        }) {
            say(&app, PRESSED, ());
        }
        crate::linux_window::somebody_sees_it();
        take_keys();
    }
    if said.moved {
        come_forward();
    }
    if let Some(allowed) = said.allowed {
        tell(|news| news.allowed = allowed);
    }
    if let Some(full) = said.full {
        if let Some(window) = with(|surface| {
            surface.full = full;
            surface.window.clone()
        }) {
            if full { window.fullscreen() } else { window.unfullscreen() }
        }
        stand();
    }
}

/// Discord goes to another room while nobody is at it: one of its notifications
/// was pressed. Somebody who has just left may still have pressed a room.
fn come_forward() {
    let Some((app, page, window, front)) = with(|surface| {
        let left = surface.news.ready && surface.touched.elapsed() > Duration::from_secs(5);
        left.then(|| (surface.app.clone(), surface.page, surface.window.clone(), surface.front))
    })
    .flatten() else { return };
    let mut here = window.is_active();
    x11(|xlib, display| here |= page.is_some_and(|page| has_keys(xlib, display, page)));
    if front && here {
        return;
    }
    crate::desktop::show_main(&app);
    say(&app, WANTED, ());
}

fn has_keys(xlib: &xlib::Xlib, display: *mut xlib::Display, page: xlib::Window) -> bool {
    let (mut window, mut revert) = (0, 0);
    // SAFETY: two numbers of our own to write into.
    unsafe { (xlib.XGetInputFocus)(display, &mut window, &mut revert) };
    window == page
}

/// The keyboard goes into Chromium's window. The desktop gives it only to
/// windows it knows, and this one it doesn't.
fn take_keys() {
    let Some(Some(page)) = with(|surface| surface.page.filter(|_| surface.front && surface.place.dim <= 0.0)) else { return };
    x11(|xlib, display| {
        if !has_keys(xlib, display, page) {
            // SAFETY: as above.
            unsafe { (xlib.XSetInputFocus)(display, page, xlib::RevertToParent, xlib::CurrentTime) };
        }
    });
}

fn give_keys_back() {
    let Some((Some(page), window)) = with(|surface| {
        surface.typing = false;
        (surface.page, surface.window.clone())
    }) else { return };
    let Some(top) = window.window() else { return };
    let top = xid(&top);
    x11(|xlib, display| {
        if !has_keys(xlib, display, page) {
            return;
        }
        // The same word the desktop sends when it gives a window the keyboard: GDK knows where to put it.
        // SAFETY: plain data, and a window of our own.
        unsafe {
            let atom = |name: &std::ffi::CStr| (xlib.XInternAtom)(display, name.as_ptr(), xlib::False) as std::ffi::c_long;
            let mut data = xlib::ClientMessageData::new();
            data.set_long(0, atom(c"WM_TAKE_FOCUS"));
            data.set_long(1, xlib::CurrentTime as std::ffi::c_long);
            let mut event = xlib::XEvent {
                client_message: xlib::XClientMessageEvent { type_: xlib::ClientMessage, serial: 0, send_event: xlib::True, display, window: top, message_type: atom(c"WM_PROTOCOLS") as xlib::Atom, format: 32, data },
            };
            (xlib.XSendEvent)(display, top, xlib::False, xlib::NoEventMask, &mut event);
            (xlib.XFlush)(display);
        }
    });
}

/// Left, top, width and height in the window, and how large one of the page's pixels is there.
fn measure(surface: &Surface) -> ([i32; 4], f64) {
    let (left, top) = surface.wabi.translate_coordinates(&surface.window, 0, 0).unwrap_or_default();
    let ([x, y, wide, high], scale) = stands(&surface.place, surface.seen, (surface.wabi.allocated_width(), surface.wabi.allocated_height()), surface.full);
    ([left + x, top + y, wide, high], scale)
}

/// What is left of a surface this large where Wabi covers it.
fn uncovered(place: &Place, scale: f64, wide: i32, high: i32) -> cairo::Region {
    let region = cairo::Region::create_rectangle(&cairo::RectangleInt::new(0, 0, wide, high));
    for [x, y, right, bottom] in cut_boxes(place, scale) {
        let _ = region.subtract_rectangle(&cairo::RectangleInt::new(x, y, right - x, bottom - y));
    }
    region
}

pub fn place(place: Place) {
    let was = with(|surface| surface.place.dim > 0.0);
    let changed = with(|surface| {
        let now = (surface.wabi.allocated_width(), surface.wabi.allocated_height());
        let changed = surface.place != place || surface.seen != now;
        (surface.place, surface.seen) = (place, now);
        changed
    });
    if changed == Some(true) {
        stand();
    }
    // A dialog of Wabi's has the keyboard as long as it is open, also one that came up by itself.
    match was.zip(with(|surface| surface.place.dim > 0.0)) {
        Some((false, true)) => give_keys_back(),
        Some((true, false)) => {
            with(|surface| surface.typing = surface.front);
            take_keys();
        }
        _ => {}
    }
}

fn stand() {
    let Some((frame, page, [left, top, wide, high], region, clicks, zoom)) = with(|surface| {
        let (at, scale) = measure(surface);
        let region = if surface.full { cairo::Region::create_rectangle(&cairo::RectangleInt::new(0, 0, at[2], at[3])) } else { uncovered(&surface.place, scale, at[2], at[3]) };
        // Behind a dialog it is seen but takes no clicks: they go to Wabi.
        let clicks = if surface.place.dim > 0.0 && !surface.full { cairo::Region::create() } else { region.clone() };
        let zoom = ((surface.zoom - scale).abs() > 0.01).then(|| {
            surface.zoom = scale;
            scale
        });
        (surface.frame.clone(), surface.page, at, region, clicks, zoom)
    }) else { return };
    frame.move_resize(left, top, wide, high);
    frame.shape_combine_region(Some(&region), 0, 0);
    frame.input_shape_combine_region(&clicks, 0, 0);
    if let Some(page) = page {
        let dense = frame.scale_factor();
        x11(|xlib, display| {
            // SAFETY: as above.
            unsafe { (xlib.XMoveResizeWindow)(display, page, 0, 0, (wide * dense) as u32, (high * dense) as u32) };
        });
    }
    if let Some(zoom) = zoom {
        order(serde_json::json!({ "zoom": zoom }));
    }
    says_where();
}

/// Chromium hears where it is on the screen only when somebody tells it, and
/// puts its menus there. A window's own desktop would do this.
fn says_where() {
    let Some((Some(page), frame)) = with(|surface| (surface.page, surface.frame.clone())) else { return };
    let (_, x, y) = frame.origin();
    let dense = frame.scale_factor();
    let (wide, high) = (frame.width() * dense, frame.height() * dense);
    x11(|xlib, display| {
        let mut event = xlib::XEvent {
            configure: xlib::XConfigureEvent {
                type_: xlib::ConfigureNotify, serial: 0, send_event: xlib::True, display, event: page, window: page,
                x: x * dense, y: y * dense, width: wide, height: high, border_width: 0, above: 0, override_redirect: xlib::False,
            },
        };
        // SAFETY: plain data for a window by number.
        unsafe { (xlib.XSendEvent)(display, page, xlib::False, xlib::StructureNotifyMask, &mut event) };
    });
}

/// In front as soon as there is something to see.
fn show() {
    let Some((frame, seen)) = with(|surface| (surface.frame.clone(), surface.front && surface.page.is_some())) else { return };
    if seen {
        frame.show();
        frame.raise();
        order(serde_json::json!({ "show": true }));
        take_keys();
    } else {
        frame.hide();
    }
}

pub fn hide() {
    give_keys_back();
    let Some(wabi) = with(|surface| {
        (surface.front, surface.touched) = (false, Instant::now());
        surface.wabi.clone()
    }) else { return };
    show();
    order(serde_json::json!({ "hide": true }));
    wabi.grab_focus();
}

pub fn close() {
    hide();
    if let Some(surface) = SURFACE.with(|slot| slot.borrow_mut().take()) {
        // Its orders end with it, and with them the helper.
        drop(surface.orders);
        if let Some(helper) = helper() {
            std::thread::spawn(move || end(&helper, 30));
        }
        // What has arrived of Chromium stays, and the next time goes on from there.
        if let Some(fetching) = surface.fetching {
            fetching.abort();
        }
        // GDK lets go of the window here, and so does Rust when `surface` ends. One more hold makes that come out even.
        std::mem::forget(surface.frame.clone());
        surface.frame.destroy();
    }
}

pub fn take_back() {
    order(serde_json::json!({ "forget": true }));
}

pub fn again() {
    // Still being fetched, or started and not there yet.
    if with(|surface| surface.news.fetching.is_some() || (surface.orders.is_some() && surface.page.is_none())).unwrap_or(true) {
        return;
    }
    tell(|news| news.trouble = None);
    if with(|surface| surface.page.is_some()).unwrap_or(false) {
        order(serde_json::json!({ "go": START }));
    } else {
        begin();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_wabi_covers_is_cut_out_in_the_windows_own_pixels() {
        let place = Place { left: 80.0, top: 40.0, width: 1000.0, height: 700.0, page_width: 1200.0, cuts: vec![[90.0, 640.0, 200.0, 80.0]], ..Place::default() };
        let region = uncovered(&place, 1.5, 1500, 1050);
        assert!(region.contains_point(10, 890) && !region.contains_point(20, 905) && !region.contains_point(310, 1015) && region.contains_point(320, 905));
        let whole = Place { cuts: vec![[80.0, 40.0, 1000.0, 700.0]], ..place };
        assert!(uncovered(&whole, 1.5, 1500, 1050).is_empty());
    }

    #[test]
    fn a_helper_that_hangs_is_ended_all_the_same() {
        let hangs = Mutex::new(Command::new("sleep").arg("60").spawn().unwrap());
        end(&hangs, 2);
        assert!(lock(&hangs).try_wait().unwrap().is_some());
        // Once more does nothing.
        end(&hangs, 0);
    }

    #[test]
    fn a_line_of_the_helpers_says_one_thing() {
        let said: Said = serde_json::from_str(r#"{"window":8388610}"#).unwrap();
        assert_eq!((said.window, said.up, said.full), (Some(8388610), false, None));
        let said: Said = serde_json::from_str(r#"{"trouble":"line"}"#).unwrap();
        assert_eq!(said.trouble.as_deref(), Some("line"));
    }
}
