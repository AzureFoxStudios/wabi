// Can a piece be cut out of a WebView2 that lies over another one, and do presses in the hole reach the one below?
use std::{cell::RefCell, process::Command, sync::mpsc, time::{Duration, Instant}};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{core::*, Win32::{Foundation::*, Graphics::Gdi::*, System::{Com::*, LibraryLoader::*}, UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*}}};

extern "system" fn proc(w: HWND, m: u32, a: WPARAM, b: LPARAM) -> LRESULT { unsafe { DefWindowProcW(w, m, a, b) } }
fn pump(ms: u64) { let end = Instant::now() + Duration::from_millis(ms); unsafe { let mut m = MSG::default(); while Instant::now() < end { while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() { let _ = TranslateMessage(&m); DispatchMessageW(&m); } std::thread::sleep(Duration::from_millis(5)); } } }
fn shot(name: &str) { let s = format!("Add-Type -AssemblyName System.Windows.Forms,System.Drawing;$b=New-Object Drawing.Bitmap 1024,768;[Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size);$b.Save('{}\\{name}.png')", std::env::var("SHOTS").unwrap()); println!("shot {name}: {:?}", Command::new("powershell").args(["-NoProfile", "-Command", &s]).status()); }
fn view(host: HWND, folder: &str) -> windows::core::Result<(ICoreWebView2Controller, ICoreWebView2)> { unsafe {
    let (tx, rx) = mpsc::channel(); let f = HSTRING::from(folder);
    CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(Box::new(move |h| CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &f, None, &h).map_err(webview2_com::Error::WindowsError)), Box::new(move |e, env| { e?; tx.send(env.unwrap()).unwrap(); Ok(()) })).unwrap();
    let env = rx.recv().unwrap(); let (tx, rx) = mpsc::channel();
    CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(Box::new(move |h| env.CreateCoreWebView2Controller(host, &h).map_err(webview2_com::Error::WindowsError)), Box::new(move |e, c| { e?; tx.send(c.unwrap()).unwrap(); Ok(()) })).unwrap();
    let c: ICoreWebView2Controller = rx.recv().unwrap(); let mut r = RECT::default(); GetClientRect(host, &mut r)?; c.SetBounds(r)?; c.SetIsVisible(true)?; let v = c.CoreWebView2()?; Ok((c, v)) } }
fn title(v: &ICoreWebView2) -> String { unsafe { let mut t = PWSTR::null(); v.DocumentTitle(&mut t).unwrap(); take_pwstr(t) } }
fn click(x: i32, y: i32) { unsafe { SetCursorPos(x, y).unwrap(); pump(150); for f in [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP] { mouse_event(f, 0, 0, 0, 0); pump(60); } pump(500); } }
fn main() -> windows::core::Result<()> { unsafe {
    CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?; let me: HINSTANCE = GetModuleHandleW(None)?.into();
    RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), hInstance: me, lpszClassName: w!("probe"), hbrBackground: CreateSolidBrush(COLORREF(0x1f1c1c)), ..Default::default() });
    let top = CreateWindowExW(WS_EX_TOPMOST, w!("probe"), w!("Wabi stand-in"), WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN, 0, 0, 1000, 700, None, None, Some(me), None)?;
    let below = CreateWindowExW(Default::default(), w!("probe"), w!(""), WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, 0, 0, 1000, 700, Some(top), None, Some(me), None)?;
    let tmp = std::env::temp_dir(); let (_a, wabi) = view(below, tmp.join("a").to_str().unwrap())?;
    wabi.NavigateToString(w!("<title>none</title><body style='margin:0;background:#2a6;color:#fff;font:30px sans-serif' onmousedown='document.title=`wabi ${event.clientX},${event.clientY}`' onkeydown='document.title=`key ${event.key}`'>Wabi<div style='position:fixed;left:300px;top:300px'>a menu of Wabi's</div>"))?;
    let host = CreateWindowExW(Default::default(), w!("probe"), w!(""), WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN, 84, 0, 916, 700, Some(top), None, Some(me), None)?;
    SetWindowPos(host, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)?;
    let t = Instant::now(); let (b, discord) = view(host, tmp.join("b").to_str().unwrap())?; discord.Navigate(w!("https://discord.com/login"))?; println!("made in {:?}", t.elapsed()); pump(12000); println!("title {}", title(&discord)); shot("w1-over");
    let cut = |hole: Option<RECT>| { let all = CreateRectRgn(0, 0, 916, 700); if let Some(h) = hole { let r = CreateRectRgn(h.left, h.top, h.right, h.bottom); CombineRgn(Some(all), Some(all), Some(r), RGN_DIFF); let _ = DeleteObject(r.into()); } SetWindowRgn(host, Some(all), true); };
    cut(Some(RECT { left: 200, top: 280, right: 500, bottom: 380 })); pump(800); shot("w2-hole"); click(400, 320); println!("press in the hole: {}", title(&wabi)); click(600, 600); println!("press beside it: {}", title(&wabi));
    println!("== dim: seen, takes no presses"); cut(None); let _ = EnableWindow(host, false); pump(300); click(600, 600); println!("press on a disabled one: {}", title(&wabi)); shot("w3-disabled"); let _ = EnableWindow(host, true);
    println!("== HTTRANSPARENT by an extended style"); SetWindowLongPtrW(host, GWL_EXSTYLE, GetWindowLongPtrW(host, GWL_EXSTYLE) | (WS_EX_TRANSPARENT | WS_EX_LAYERED).0 as isize); let _ = SetLayeredWindowAttributes(host, COLORREF(0), 150, LWA_ALPHA); pump(500); click(610, 610); println!("press through a layered one: {}", title(&wabi)); shot("w4-layered");
    SetWindowLongPtrW(host, GWL_EXSTYLE, 0); pump(300); println!("== smaller and back"); SetWindowPos(host, None, 84, 0, 600, 500, SWP_NOZORDER)?; b.SetBounds(RECT { left: 0, top: 0, right: 600, bottom: 500 })?; cut(None); pump(1000); shot("w5-smaller");
    let _ = ShowWindow(host, SW_HIDE); b.SetIsVisible(false)?; pump(500); shot("w6-hidden"); click(500, 400); println!("press when it is hidden: {}", title(&wabi)); let _ = ShowWindow(host, SW_SHOW); b.SetIsVisible(true)?; pump(500); shot("w7-back");
    b.Close()?; println!("done"); let _ = RefCell::new(0); Ok(()) } }
