//! The surface on Windows: a second WebView2 over Wabi's, in a child window of
//! its own. Windows has Chromium already, so nothing is fetched here. The child
//! window is cut out where Wabi covers it, and switched off behind a dialog,
//! so presses go through to Wabi.
use super::{cut_boxes, is_discord, stands, unread, way_of, News, Place, Way, NEWS, PRESSED, START, WANTED};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeSet,
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use webview2_com::{
    take_pwstr, ContainsFullScreenElementChangedEventHandler, ContentLoadingEventHandler, CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    DocumentTitleChangedEventHandler, FocusChangedEventHandler, FrameCreatedEventHandler, FramePermissionRequestedEventHandler, LaunchingExternalUriSchemeEventHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler,
    PermissionRequestedEventHandler, ProcessFailedEventHandler, SetPermissionStateCompletedHandler, SourceChangedEventHandler, WindowCloseRequestedEventHandler,
};
use windows::{
    core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE},
        Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, SetWindowRgn, RGN_DIFF},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::EnableWindow,
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetForegroundWindow, GetWindowLongPtrW, LoadIconW, RegisterClassW, SetWindowLongPtrW, SetWindowPos, ShowWindow, CW_USEDEFAULT,
                GWL_STYLE, HWND_TOP, SWP_NOACTIVATE, SWP_NOZORDER, SW_HIDE, SW_MAXIMIZE, SW_RESTORE, SW_SHOW, SW_SHOWNA, WINDOW_EX_STYLE, WM_CLOSE, WM_DPICHANGED, WM_MOVE, WM_SETFOCUS, WM_SIZE, WNDCLASSW,
                WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_OVERLAPPEDWINDOW,
            },
        },
    },
};

struct Surface {
    app: AppHandle,
    /// Counts up, so that an engine that arrives late is not taken for the next one.
    turn: u32,
    top: HWND,
    host: HWND,
    page: Option<ICoreWebView2Controller>,
    /// The engine was asked for and hasn't answered yet.
    starting: bool,
    place: Place,
    /// How large Wabi's page was when it said the place.
    seen: (i32, i32),
    zoom: f64,
    front: bool,
    /// The keyboard was in Discord when it was last in front.
    typing: bool,
    /// When somebody last did something with it here.
    touched: Instant,
    /// Discord is in a room already, so that the next one is somebody's doing.
    settled: bool,
    full: bool,
    /// What the person lets it use, "audio" and "video". It lies in a file of Wabi's own.
    allowed: BTreeSet<&'static str>,
    /// What they said no to, and when they last did. It holds until the next press in Discord.
    refused: BTreeSet<&'static str>,
    refused_at: Instant,
    questions: Vec<Question>,
    popped: Vec<(HWND, ICoreWebView2Controller)>,
    news: News,
}

/// Discord waits for the microphone or the camera until the person has answered.
struct Question {
    device: &'static str,
    args: ICoreWebView2PermissionRequestedEventArgs,
    wait: ICoreWebView2Deferral,
}
impl Question {
    /// Discord may have gone on without an answer, and then there is nobody left to tell.
    fn answer(self, allow: bool) {
        // SAFETY: WebView2's own objects, on their thread.
        unsafe {
            let _ = self.args.SetState(if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY });
            let _ = self.wait.Complete();
        }
    }
}

thread_local! {
    /// Windows belong to the thread that made them, the main one.
    static SURFACE: RefCell<Option<Surface>> = const { RefCell::new(None) };
    static TURN: Cell<u32> = const { Cell::new(0) };
    static WATCHED: Cell<bool> = const { Cell::new(false) };
}

/// Never call Windows or WebView2 in here, they may call back.
fn with<T>(run: impl FnOnce(&mut Surface) -> T) -> Option<T> {
    SURFACE.with(|surface| surface.try_borrow_mut().ok()?.as_mut().map(run))
}

fn current(turn: u32) -> bool {
    with(|surface| surface.turn == turn).unwrap_or(false)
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

fn trouble(turn: u32, why: &dyn std::fmt::Display) {
    log::warn!("Discord's page: {why}");
    if current(turn) {
        with(|surface| surface.starting = false);
        tell(|news| (news.ready, news.trouble) = (false, Some("stopped")));
    }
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

extern "system" fn plain(window: HWND, message: u32, one: WPARAM, two: LPARAM) -> LRESULT {
    // SAFETY: what Windows handed in goes to its own default.
    unsafe { DefWindowProcW(window, message, one, two) }
}

fn make(app: &AppHandle, place: Place) -> Result<Surface, String> {
    let main = app.get_webview_window("main").ok_or("Main window unavailable")?;
    let top = HWND(main.hwnd().map_err(|error| error.to_string())?.0);
    // SAFETY: a plain child window of Wabi's own, made and used on the main thread.
    let host = unsafe {
        let me: HINSTANCE = GetModuleHandleW(None).map_err(|error| error.to_string())?.into();
        if !WATCHED.get() {
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(plain),
                hInstance: me,
                lpszClassName: w!("WabiDiscord"),
                // Discord's own ground (1c1c1f), so that nothing flashes white before its first picture.
                hbrBackground: CreateSolidBrush(COLORREF(0x1f_1c1c)),
                ..Default::default()
            });
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(popped),
                hInstance: me,
                lpszClassName: POPPED,
                // Wabi's own, which the build puts in under this number.
                hIcon: LoadIconW(Some(me), PCWSTR(32512 as *const u16)).unwrap_or_default(),
                hbrBackground: CreateSolidBrush(COLORREF(0x1f_1c1c)),
                ..Default::default()
            });
        }
        CreateWindowExW(WINDOW_EX_STYLE::default(), w!("WabiDiscord"), w!("Discord"), WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, 1, 1, Some(top), None, Some(me), None).map_err(|error| error.to_string())?
    };
    watch(&main);
    let turn = TURN.get().wrapping_add(1);
    TURN.set(turn);
    let allowed = kept(app).and_then(|file| std::fs::read(file).ok()).and_then(|text| serde_json::from_slice::<Vec<String>>(&text).ok()).unwrap_or_default();
    let allowed: BTreeSet<_> = DEVICES.into_iter().filter(|device| allowed.iter().any(|one| one == device)).collect();
    Ok(Surface {
        app: app.clone(), turn, top, host, page: None, starting: false, place, seen: (0, 0), zoom: 0.0, front: true, typing: true,
        touched: Instant::now(), settled: false, full: false,
        news: News { running: true, allowed: !allowed.is_empty(), ..News::default() }, allowed, refused: BTreeSet::new(), refused_at: Instant::now(), questions: Vec::new(), popped: Vec::new(),
    })
}

fn folder(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app.path().app_local_data_dir()?.join("discord"))
}

const DEVICES: [&str; 2] = ["audio", "video"];
fn kept(app: &AppHandle) -> Option<PathBuf> {
    folder(app).ok().map(|folder| folder.join("allowed.json"))
}

/// After the answers changed: keeps them, and Wabi's page hears whether there is a question and something to take back.
fn keep() {
    let Some((app, allowed)) = with(|surface| (surface.app.clone(), surface.allowed.clone())) else { return };
    if let Some(file) = kept(&app) {
        if let Err(error) = std::fs::write(&file, serde_json::json!(allowed).to_string()) {
            // A full disk, for one. Without the file it asks once more; an old yes never stays in it.
            log::warn!("The answer for Discord's microphone is not kept: {error}");
            let _ = std::fs::remove_file(file);
        }
    }
    tell_asked();
}

fn tell_asked() {
    if let Some((asks, allowed)) = with(|surface| (surface.questions.first().map(|one| one.device), !surface.allowed.is_empty())) {
        tell(|news| (news.asks, news.allowed) = (asks, allowed));
    }
}

/// One question for each device, however often Discord asks while it is open. WebView2's own question would keep the
/// yes, and then it counts for what Discord embeds too. So Wabi asks, and WebView2 hears the answer for this one time.
fn ask(device: &'static str, args: &ICoreWebView2PermissionRequestedEventArgs) -> windows::core::Result<()> {
    // SAFETY: WebView2's own object, in its own call.
    unsafe {
        let pressed = yes(|to| args.IsUserInitiated(to));
        let known = with(|surface| {
            if surface.allowed.contains(device) {
                return Some(true);
            }
            // Discord asks several times when somebody joins a call, and "Not now" holds for all of them. For five seconds
            // a press from before the question still counts as one; the next one is noticed by the keyboard going there.
            (surface.refused.contains(device) && !(pressed && surface.refused_at.elapsed() > Duration::from_secs(5))).then_some(false)
        });
        match known {
            Some(Some(true)) => args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW),
            Some(None) => {
                let mut question = Some(Question { device, args: args.clone(), wait: args.GetDeferral()? });
                with(|surface| surface.questions.extend(question.take()));
                // One that nobody can be asked is a no, or Discord would wait for ever.
                if let Some(question) = question {
                    question.answer(false);
                }
                tell_asked();
                Ok(())
            }
            _ => args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY),
        }
    }
}

pub fn answer(device: &str, allow: bool) {
    let answered = with(|surface| {
        let (answered, open): (Vec<_>, Vec<_>) = std::mem::take(&mut surface.questions).into_iter().partition(|one| one.device == device);
        surface.questions = open;
        if let Some(&Question { device, .. }) = answered.first() {
            if allow {
                surface.allowed.insert(device);
                surface.refused.remove(device);
            } else {
                surface.refused.insert(device);
                surface.refused_at = Instant::now();
            }
        }
        answered
    });
    let Some(answered) = answered.filter(|answered| !answered.is_empty()) else { return };
    keep();
    answered.into_iter().for_each(|one| one.answer(allow));
    // The press went to Wabi's page, and the person goes on in Discord. After a no the keyboard stays here: that way the
    // next press in Discord is noticed.
    if with(|surface| {
        let back = surface.front && surface.refused.is_empty();
        surface.typing |= back;
        back
    }) == Some(true)
    {
        take_keys();
    }
}

/// Whoever asked is gone: the page loads again or closes.
fn drop_questions() {
    let open = with(|surface| std::mem::take(&mut surface.questions)).unwrap_or_default();
    open.into_iter().for_each(|one| one.answer(false));
    tell_asked();
}

/// What Discord holds already would stay open, so its page starts over. Loading it again is not enough: in a call it
/// would ask the person whether it may, and "no" would leave it the microphone.
pub fn take_back() {
    let page = with(|surface| {
        surface.allowed.clear();
        surface.refused.clear();
        (surface.zoom, surface.settled, surface.full) = (0.0, false, false);
        surface.page.take()
    });
    keep();
    drop_questions();
    pop_in(None);
    if let Some(Some(page)) = page {
        tell(|news| (news.ready, news.trouble) = (false, None));
        // SAFETY: as above, for the last time.
        let _ = unsafe { page.Close() };
        begin();
    }
}

/// Once: what the window does stays the same when Discord is closed and opened again.
fn watch(main: &tauri::WebviewWindow) {
    if WATCHED.replace(true) {
        return;
    }
    let app = main.app_handle().clone();
    main.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => stand(),
        WindowEvent::Moved(_) => {
            if let Some(Some(page)) = with(|surface| surface.page.clone()) {
                // SAFETY: WebView2's own object, on its thread. It puts its menus where the window is.
                let _ = unsafe { page.NotifyParentWindowPositionChanged() };
            }
        }
        // Coming back from another program, the keyboard is where it was. Wabi's page takes it first.
        WindowEvent::Focused(true) if with(|surface| surface.front && surface.typing).unwrap_or(false) => {
            let _ = app.run_on_main_thread(take_keys);
        }
        _ => {}
    });
}

/// Starts the engine: first its surroundings with a folder of their own, then the view.
fn begin() {
    let Some(Some((app, turn, host))) = with(|surface| (!std::mem::replace(&mut surface.starting, true)).then(|| (surface.app.clone(), surface.turn, surface.host))) else { return };
    let folder = match folder(&app) {
        Ok(folder) => folder,
        Err(error) => return trouble(turn, &error),
    };
    if let Err(error) = std::fs::create_dir_all(&folder) {
        return trouble(turn, &error);
    }
    let folder = HSTRING::from(folder.as_os_str());
    let arrived = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, page| {
        match result.map(|()| page) {
            Ok(Some(page)) if current(turn) => {
                if let Err(error) = settle_in(&page, turn) {
                    trouble(turn, &error);
                }
            }
            // Closed again before it was there.
            // SAFETY: as above.
            Ok(Some(page)) => unsafe { page.Close()? },
            Ok(None) => trouble(turn, &"no view came"),
            Err(error) => trouble(turn, &error),
        }
        Ok(())
    }));
    let around = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, environment| {
        match result.map(|()| environment) {
            Ok(Some(environment)) if current(turn) => {
                // SAFETY: the window made above; `current` says that it is still there.
                if let Err(error) = unsafe { environment.CreateCoreWebView2Controller(host, &arrived) } {
                    trouble(turn, &error);
                }
            }
            Ok(_) => {}
            Err(error) => trouble(turn, &error),
        }
        Ok(())
    }));
    // No options: the browser name and everything else stay as WebView2 has them.
    // SAFETY: both texts live until the call is over.
    if let Err(error) = unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &folder, None, &around) } {
        trouble(turn, &error);
    }
}

/// A text that WebView2 hands out.
fn text(ask: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut text = PWSTR::null();
    match ask(&mut text) {
        Ok(()) => take_pwstr(text),
        Err(_) => String::new(),
    }
}

fn yes(ask: impl FnOnce(*mut BOOL) -> windows::core::Result<()>) -> bool {
    let mut answer = BOOL::default();
    ask(&mut answer).is_ok() && answer.as_bool()
}

fn leave(address: String) {
    if let Err(error) = crate::shell_commands::open_external_url(address) {
        log::warn!("A link from Discord did not open: {error}");
    }
}

/// How both look before Discord paints anything, and what they never have.
fn ground(controller: &ICoreWebView2Controller) -> windows::core::Result<()> {
    // SAFETY: WebView2's objects, on the thread that made them.
    unsafe {
        let settings = controller.CoreWebView2()?.Settings()?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        if let Ok(controller) = controller.cast::<ICoreWebView2Controller2>() {
            controller.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 255, R: 0x1c, G: 0x1c, B: 0x1f })?;
        }
    }
    Ok(())
}

/// Where a page of Discord's may go and what it may use. The same for a window that it pops out.
fn guard(page: &ICoreWebView2) -> windows::core::Result<()> {
    let token = &mut 0;
    // SAFETY: as above; the handlers live as long as the view.
    unsafe {
        page.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let address = text(|to| args.Uri(to));
                if !is_discord(&address) {
                    args.SetCancel(true)?;
                    if yes(|to| args.IsUserInitiated(to)) {
                        leave(address);
                    }
                }
                Ok(())
            })),
            token,
        )?;
        page.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(|page, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                // No window without a press, and Discord doesn't start over either: that would end a call.
                if !yes(|to| args.IsUserInitiated(to)) {
                    return Ok(());
                }
                let address = text(|to| args.Uri(to));
                match (way_of(&address), with(|surface| surface.page.clone()).flatten()) {
                    (Way::Here, Some(page)) => page.CoreWebView2()?.Navigate(&HSTRING::from(address))?,
                    (Way::Here, None) => {}
                    (Way::Window, _) => {
                        if let Some(page) = page {
                            pop_out(&page, args)?;
                        }
                    }
                    // A file somebody sent comes down in the browser too: shown in here, it would take Discord's place.
                    _ => leave(address),
                }
                Ok(())
            })),
            token,
        )?;
        page.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                match kind {
                    COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY | COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => return Ok(()),
                    // WebView2 would say no by itself.
                    COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS if is_discord(&text(|to| args.Uri(to))) => return args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW),
                    _ => {}
                }
                // Kept by WebView2, a yes would stay for good and count for what Discord embeds.
                args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?.SetSavesInProfile(false)?;
                let own = is_discord(&text(|to| args.Uri(to)));
                match kind {
                    COREWEBVIEW2_PERMISSION_KIND_MICROPHONE if own => ask("audio", &args),
                    COREWEBVIEW2_PERMISSION_KIND_CAMERA if own => ask("video", &args),
                    // Its own "Paste", right after a press.
                    COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ if own && yes(|to| args.IsUserInitiated(to)) => args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW),
                    _ => args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY),
                }
            })),
            token,
        )?;
        // What lies in a frame asks in Discord's name, so it is told apart here: it may play sound, and that is all.
        // Filling the screen is not asked for. This covers the frames inside it too.
        page.cast::<ICoreWebView2_4>()?.add_FrameCreated(
            &FrameCreatedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                args.Frame()?.cast::<ICoreWebView2Frame3>()?.add_PermissionRequested(
                    &FramePermissionRequestedEventHandler::create(Box::new(|_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        args.PermissionKind(&mut kind)?;
                        if kind != COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY {
                            // Kept, it would count for Discord itself too.
                            args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?.SetSavesInProfile(false)?;
                            args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                            args.SetHandled(true)?;
                        }
                        Ok(())
                    })),
                    &mut 0,
                )
            })),
            token,
        )?;
        // Programs that a page wants to start through an address of their own. On Linux there is no way to them either.
        if let Ok(page) = page.cast::<ICoreWebView2_18>() {
            page.add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| args.map_or(Ok(()), |args| args.SetCancel(true)))),
                token,
            )?;
        }
    }
    Ok(())
}

const POPPED: PCWSTR = w!("WabiDiscordWindow");

/// "Pop out" in a call: Discord opens an empty window and fills it by itself.
fn pop_out(page: &ICoreWebView2, args: ICoreWebView2NewWindowRequestedEventArgs) -> windows::core::Result<()> {
    let Some((turn, app)) = with(|surface| (surface.turn, surface.app.clone())) else { return Ok(()) };
    let dense = app.get_webview_window("main").and_then(|main| main.scale_factor().ok()).unwrap_or(1.0);
    // SAFETY: a window of our own and WebView2's objects, all on the main thread.
    unsafe {
        let wanted = args.WindowFeatures()?;
        let (mut wide, mut high) = (0, 0);
        if yes(|to| wanted.HasSize(to)) {
            wanted.Width(&mut wide)?;
            wanted.Height(&mut high)?;
        }
        let size = |wanted: u32, otherwise: u32| (f64::from(if wanted < 200 { otherwise } else { wanted.min(4000) }) * dense) as i32;
        let environment = page.cast::<ICoreWebView2_2>()?.Environment()?;
        let me: HINSTANCE = GetModuleHandleW(None)?.into();
        let window = CreateWindowExW(WINDOW_EX_STYLE::default(), POPPED, w!("Discord"), WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, size(wide, 940), size(high, 580), None, None, Some(me), None)?;
        let dark = BOOL::from(true);
        let _ = DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, (&raw const dark).cast(), size_of::<BOOL>() as u32);
        let wait = args.GetDeferral()?;
        let arrived = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, controller| {
            let filled = result.and_then(|()| match controller {
                Some(controller) if current(turn) => fill(window, &controller, &args).inspect_err(|_| {
                    let _ = controller.Close();
                }),
                Some(controller) => controller.Close().and(Err(windows::core::Error::empty())),
                None => Err(windows::core::Error::empty()),
            });
            if let Err(error) = filled {
                log::warn!("Discord's window did not open: {error}");
                let _ = DestroyWindow(window);
            }
            wait.Complete()
        }));
        environment.CreateCoreWebView2Controller(window, &arrived).inspect_err(|_| {
            let _ = DestroyWindow(window);
        })
    }
}

fn fill(window: HWND, controller: &ICoreWebView2Controller, args: &ICoreWebView2NewWindowRequestedEventArgs) -> windows::core::Result<()> {
    let token = &mut 0;
    // SAFETY: as above.
    unsafe {
        let page = controller.CoreWebView2()?;
        ground(controller)?;
        guard(&page)?;
        page.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                pop_in(Some(window));
                Ok(())
            })),
            token,
        )?;
        page.add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |page, _| {
                let full = page.is_some_and(|page| yes(|to| page.ContainsFullScreenElement(to)));
                // Without its edges, a window at its largest covers the taskbar too.
                let edges = WS_OVERLAPPEDWINDOW.0 as isize;
                let style = GetWindowLongPtrW(window, GWL_STYLE);
                let _ = ShowWindow(window, SW_RESTORE);
                SetWindowLongPtrW(window, GWL_STYLE, if full { style & !edges } else { style | edges });
                let _ = ShowWindow(window, if full { SW_MAXIMIZE } else { SW_RESTORE });
                Ok(())
            })),
            token,
        )?;
        args.SetNewWindow(&page)?;
        with(|surface| surface.popped.push((window, controller.clone())));
        let _ = ShowWindow(window, SW_SHOW);
        let (right, bottom) = inside(window);
        controller.SetBounds(RECT { left: 0, top: 0, right, bottom })?;
        controller.SetIsVisible(true)
    }
}

/// Closes one of these windows, or all of them.
fn pop_in(which: Option<HWND>) {
    let closing = with(|surface| {
        let (closing, open): (Vec<_>, Vec<_>) = std::mem::take(&mut surface.popped).into_iter().partition(|(window, _)| which.is_none_or(|one| one == *window));
        surface.popped = open;
        closing
    });
    end_windows(closing.unwrap_or_default());
}

fn end_windows(windows: Vec<(HWND, ICoreWebView2Controller)>) {
    for (window, page) in windows {
        // SAFETY: as above, for the last time.
        unsafe {
            let _ = page.Close();
            let _ = DestroyWindow(window);
        }
    }
}

extern "system" fn popped(window: HWND, message: u32, one: WPARAM, two: LPARAM) -> LRESULT {
    let page = with(|surface| surface.popped.iter().find(|(own, _)| *own == window).map(|(_, page)| page.clone())).flatten();
    if let Some(page) = page {
        // SAFETY: WebView2's own object on its thread, and for WM_DPICHANGED the place that Windows suggests.
        unsafe {
            match message {
                WM_SIZE => {
                    let (right, bottom) = inside(window);
                    let _ = page.SetBounds(RECT { left: 0, top: 0, right, bottom });
                }
                WM_MOVE => {
                    let _ = page.NotifyParentWindowPositionChanged();
                }
                WM_SETFOCUS => {
                    let _ = page.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
                WM_DPICHANGED => {
                    let to = *(two.0 as *const RECT);
                    let _ = SetWindowPos(window, None, to.left, to.top, to.right - to.left, to.bottom - to.top, SWP_NOACTIVATE | SWP_NOZORDER);
                }
                WM_CLOSE => {
                    pop_in(Some(window));
                    return LRESULT(0);
                }
                _ => {}
            }
        }
    }
    plain(window, message, one, two)
}

/// Everything in here only listens to what a browser tells its window. Nothing is put into the page.
fn settle_in(controller: &ICoreWebView2Controller, turn: u32) -> windows::core::Result<()> {
    let token = &mut 0;
    // SAFETY: WebView2's objects, all on the thread that made them; the handlers live as long as the view.
    unsafe {
        let page = controller.CoreWebView2()?;
        ground(controller)?;
        guard(&page)?;
        page.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(|page, _| {
                if let Some(page) = page {
                    let (number, dot) = unread(&text(|to| page.DocumentTitle(to)));
                    tell(|news| (news.unread, news.dot) = (number, dot));
                }
                Ok(())
            })),
            token,
        )?;
        page.add_ContentLoading(
            &ContentLoadingEventHandler::create(Box::new(|_, args| {
                if args.is_some_and(|args| !yes(|to| args.IsErrorPage(to))) {
                    with(|surface| (surface.touched, surface.settled) = (Instant::now(), false));
                    drop_questions();
                    pop_in(None);
                    tell(|news| (news.ready, news.trouble) = (true, None));
                    show();
                }
                Ok(())
            })),
            token,
        )?;
        page.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut why = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                args.WebErrorStatus(&mut why)?;
                // Going somewhere else ends a load too, and that is no trouble. Nor is a page that came with an error
                // of Discord's own: it is there and says so itself, and then there is no status.
                if !yes(|to| args.IsSuccess(to)) && why != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED && why != COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN {
                    log::warn!("Discord did not load: {}", why.0);
                    tell(|news| (news.ready, news.trouble) = (false, Some("line")));
                }
                Ok(())
            })),
            token,
        )?;
        page.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(|page, args| {
                let (Some(page), Some(args)) = (page, args) else { return Ok(()) };
                // A notification that is pressed makes Discord go to its room, and that is all there is to notice.
                // The first one after loading is Discord's own doing.
                let room = text(|to| page.Source(to)).starts_with("https://discord.com/channels/");
                if room && !yes(|to| args.IsNewDocument(to)) && with(|surface| std::mem::replace(&mut surface.settled, true)) == Some(true) {
                    come_forward();
                }
                Ok(())
            })),
            token,
        )?;
        page.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                args.ProcessFailedKind(&mut kind)?;
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED && current(turn) {
                    // All of it is gone; `again` starts a new one.
                    with(|surface| (surface.page, surface.zoom) = (None, 0.0));
                    drop_questions();
                    pop_in(None);
                } else if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    // The others come back by themselves.
                    return Ok(());
                }
                trouble(turn, &"its process ended");
                Ok(())
            })),
            token,
        )?;
        page.add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(|page, _| {
                let full = page.is_some_and(|page| yes(|to| page.ContainsFullScreenElement(to)));
                let app = with(|surface| {
                    surface.full = full;
                    surface.app.clone()
                });
                if let Some(main) = app.and_then(|app| app.get_webview_window("main")) {
                    if let Err(error) = main.set_fullscreen(full) {
                        log::warn!("Discord's video did not get the whole screen: {error}");
                    }
                }
                stand();
                Ok(())
            })),
            token,
        )?;
        controller.add_GotFocus(
            &FocusChangedEventHandler::create(Box::new(|_, _| {
                let app = with(|surface| {
                    (surface.typing, surface.touched) = (true, Instant::now());
                    surface.refused.clear();
                    surface.app.clone()
                });
                if let Some(app) = app {
                    say(&app, PRESSED, ());
                }
                Ok(())
            })),
            token,
        )?;
        controller.add_LostFocus(
            &FocusChangedEventHandler::create(Box::new(|_, _| {
                // To Wabi, not to another program.
                let here = GetForegroundWindow();
                with(|surface| surface.typing &= surface.top != here);
                Ok(())
            })),
            token,
        )?;
        with(|surface| (surface.page, surface.starting) = (Some(controller.clone()), false));
        stand();
        show();
        let start = controller.clone();
        let start = move || {
            // Closed or taken back meanwhile: then another page is on its way.
            if with(|surface| surface.page.as_ref() == Some(&start)) == Some(true) {
                if let Err(error) = start.CoreWebView2().and_then(|page| page.Navigate(&HSTRING::from(START))) {
                    trouble(turn, &error);
                }
            }
        };
        set_back(&page, start);
    }
    Ok(())
}

/// An older version let WebView2 ask and keep the answer. A yes from then would still count, without a question and for
/// what Discord embeds too. So it is set back, and only after that Discord is loaded.
fn set_back(page: &ICoreWebView2, start: impl Fn() + 'static) {
    // SAFETY: as above.
    let profile = match unsafe { page.cast::<ICoreWebView2_13>().and_then(|page| page.Profile()?.cast::<ICoreWebView2Profile4>()) } {
        Ok(profile) => profile,
        Err(error) => {
            log::warn!("This WebView2 is too old to forget a yes it gave Discord earlier: {error}");
            return start();
        }
    };
    let kinds = [COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_KIND_CAMERA];
    let open = Cell::new(kinds.len());
    let done = Rc::new(move |result: windows::core::Result<()>| {
        if let Err(error) = result {
            log::warn!("An earlier yes for Discord was not set back: {error}");
        }
        open.set(open.get() - 1);
        if open.get() == 0 {
            start();
        }
    });
    for kind in kinds {
        let told = done.clone();
        let heard = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
            told(result);
            Ok(())
        }));
        // SAFETY: as above.
        if let Err(error) = unsafe { profile.SetPermissionState(kind, w!("https://discord.com"), COREWEBVIEW2_PERMISSION_STATE_DEFAULT, &heard) } {
            done(Err(error));
        }
    }
}

/// Discord goes to another room while nobody is at it: one of its notifications
/// was pressed. Somebody who has just left may still have pressed a room.
fn come_forward() {
    let Some((app, top, front)) = with(|surface| {
        let left = surface.news.ready && surface.touched.elapsed() > Duration::from_secs(5);
        left.then(|| (surface.app.clone(), surface.top, surface.front))
    })
    .flatten() else { return };
    // SAFETY: asks for a number.
    if front && unsafe { GetForegroundWindow() } == top {
        return;
    }
    crate::desktop::show_main(&app);
    say(&app, WANTED, ());
}

fn take_keys() {
    let Some(Some(page)) = with(|surface| surface.page.clone().filter(|_| surface.front && surface.place.dim <= 0.0)) else { return };
    // SAFETY: as above.
    let _ = unsafe { page.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) };
}

/// In physical pixels, like everything of Windows' own.
fn inside(window: HWND) -> (i32, i32) {
    let mut area = RECT::default();
    // SAFETY: a place of our own to write into.
    let _ = unsafe { GetClientRect(window, &mut area) };
    (area.right, area.bottom)
}

pub fn place(place: Place) {
    let was = with(|surface| surface.place.dim > 0.0);
    let Some(now) = with(|surface| surface.top).map(inside) else { return };
    let changed = with(|surface| {
        let changed = surface.place != place || surface.seen != now;
        (surface.place, surface.seen) = (place, now);
        changed
    });
    if changed == Some(true) {
        stand();
    }
    // A dialog of Wabi's has the keyboard as long as it is open, also one that came up by itself.
    match was.zip(with(|surface| (surface.place.dim > 0.0, surface.front))) {
        Some((false, (true, true))) => keys_to_wabi(),
        Some((true, (false, true))) => {
            with(|surface| surface.typing = true);
            take_keys();
        }
        _ => {}
    }
}

fn keys_to_wabi() {
    if let Some(main) = with(|surface| surface.app.clone()).and_then(|app| app.get_webview_window("main")) {
        let _ = AsRef::<tauri::Webview>::as_ref(&main).set_focus();
    }
}

fn stand() {
    let Some(now) = with(|surface| surface.top).map(inside) else { return };
    // Put away into the taskbar.
    if now.0 == 0 || now.1 == 0 {
        return;
    }
    let dense = with(|surface| surface.app.clone()).and_then(|app| app.get_webview_window("main")).and_then(|main| main.scale_factor().ok()).unwrap_or(1.0);
    let Some((host, page, [left, top, wide, high], cuts, on, zoom)) = with(|surface| {
        let (at, scale) = stands(&surface.place, surface.seen, now, surface.full);
        let cuts = if surface.full { Vec::new() } else { cut_boxes(&surface.place, scale) };
        // WebView2 makes a page larger on a dense screen by itself, so only the rest is ours.
        let wanted = scale / dense;
        let zoom = (surface.page.is_some() && (surface.zoom - wanted).abs() > 0.01).then(|| {
            surface.zoom = wanted;
            wanted
        });
        (surface.host, surface.page.clone(), at, cuts, surface.full || surface.place.dim <= 0.0, zoom)
    }) else { return };
    // SAFETY: a window and a view of our own. A region belongs to Windows once it is set; the others are let go here.
    unsafe {
        let _ = SetWindowPos(host, Some(HWND_TOP), left, top, wide, high, SWP_NOACTIVATE);
        let all = CreateRectRgn(0, 0, wide, high);
        for [x, y, right, bottom] in cuts {
            let cut = CreateRectRgn(x, y, right, bottom);
            CombineRgn(Some(all), Some(all), Some(cut), RGN_DIFF);
            let _ = DeleteObject(cut.into());
        }
        SetWindowRgn(host, Some(all), true);
        // Behind a dialog it is seen but takes no clicks: they go to Wabi.
        let _ = EnableWindow(host, on);
        if let Some(page) = page {
            let _ = page.SetBounds(RECT { left: 0, top: 0, right: wide, bottom: high });
            if let Some(zoom) = zoom {
                let _ = page.SetZoomFactor(zoom);
            }
        }
    }
}

/// In front as soon as there is something to see.
fn show() {
    let Some((host, page, seen)) = with(|surface| (surface.host, surface.page.clone(), surface.front && surface.page.is_some())) else { return };
    // SAFETY: as above.
    unsafe {
        let _ = ShowWindow(host, if seen { SW_SHOWNA } else { SW_HIDE });
        if let Some(page) = page {
            let _ = page.SetIsVisible(seen);
        }
    }
    if seen {
        take_keys();
    }
}

pub fn hide() {
    with(|surface| (surface.front, surface.typing, surface.touched) = (false, false, Instant::now()));
    show();
    keys_to_wabi();
}

pub fn close() {
    hide();
    // Out of its place first: what ends in here has nothing to tell Wabi's page any more.
    if let Some(surface) = SURFACE.with(|slot| slot.borrow_mut().take()) {
        surface.questions.into_iter().for_each(|one| one.answer(false));
        end_windows(surface.popped);
        // SAFETY: as above, for the last time.
        unsafe {
            if let Some(page) = surface.page {
                let _ = page.Close();
            }
            let _ = DestroyWindow(surface.host);
        }
    }
}

pub fn again() {
    tell(|news| news.trouble = None);
    match with(|surface| surface.page.clone()).flatten() {
        Some(page) => {
            // SAFETY: as above.
            let gone = unsafe { page.CoreWebView2().and_then(|page| page.Navigate(&HSTRING::from(START))) };
            if let (Err(error), Some(turn)) = (gone, with(|surface| surface.turn)) {
                trouble(turn, &error);
            }
        }
        None => begin(),
    }
}
