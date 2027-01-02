//! The surface on Windows: a second WebView2 over Wabi's, in a child window of
//! its own. Windows has Chromium already, so nothing is fetched here. The child
//! window is cut out where Wabi covers it, and switched off behind a dialog,
//! so presses go through to Wabi.
use super::{cut_boxes, is_discord, stands, unread, way_of, News, Place, Way, NEWS, PRESSED, START, WANTED};
use std::{
    cell::{Cell, RefCell},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use webview2_com::{
    take_pwstr, ContainsFullScreenElementChangedEventHandler, ContentLoadingEventHandler, CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    DocumentTitleChangedEventHandler, FocusChangedEventHandler, FrameCreatedEventHandler, FramePermissionRequestedEventHandler, LaunchingExternalUriSchemeEventHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler,
    PermissionRequestedEventHandler, ProcessFailedEventHandler, SourceChangedEventHandler,
};
use windows::{
    core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Gdi::{CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, SetWindowRgn, RGN_DIFF},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::EnableWindow,
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetForegroundWindow, RegisterClassW, SetWindowPos, ShowWindow, HWND_TOP, SWP_NOACTIVATE, SW_HIDE, SW_SHOWNA, WINDOW_EX_STYLE,
                WNDCLASSW, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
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
    news: News,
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
        }
        CreateWindowExW(WINDOW_EX_STYLE::default(), w!("WabiDiscord"), w!("Discord"), WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, 0, 0, 1, 1, Some(top), None, Some(me), None).map_err(|error| error.to_string())?
    };
    watch(&main);
    let turn = TURN.get().wrapping_add(1);
    TURN.set(turn);
    Ok(Surface {
        app: app.clone(), turn, top, host, page: None, starting: false, place, seen: (0, 0), zoom: 0.0, front: true, typing: true,
        touched: Instant::now(), settled: false, full: false, news: News { running: true, ..News::default() },
    })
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
    let folder = match app.path().app_local_data_dir().map(|data| data.join("discord")) {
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

/// Everything in here only listens to what a browser tells its window. Nothing is put into the page.
fn settle_in(controller: &ICoreWebView2Controller, turn: u32) -> windows::core::Result<()> {
    let token = &mut 0;
    // SAFETY: WebView2's objects, all on the thread that made them; the handlers live as long as the view.
    unsafe {
        let page = controller.CoreWebView2()?;
        let settings = page.Settings()?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        if let Ok(controller) = controller.cast::<ICoreWebView2Controller2>() {
            controller.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 255, R: 0x1c, G: 0x1c, B: 0x1f })?;
        }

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
                match way_of(&address) {
                    Way::Here => {
                        if let Some(page) = page {
                            page.Navigate(&HSTRING::from(address))?;
                        }
                    }
                    Way::Nowhere => {}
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
                if !is_discord(&text(|to| args.Uri(to))) {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                } else if kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
                    // Its own "Paste", right after a press. WebView2 would keep a yes for good, and then the page
                    // could read the clipboard at any time.
                    args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?.SetSavesInProfile(false)?;
                    args.SetState(if yes(|to| args.IsUserInitiated(to)) { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY })?;
                } else if kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS {
                    // WebView2 would say no by itself.
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
                // For the rest WebView2 asks the person, in their language, and keeps the answer.
                Ok(())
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
        page.Navigate(&HSTRING::from(START))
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
    if let Some(surface) = SURFACE.with(|slot| slot.borrow_mut().take()) {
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
