// Step 3 in the real Windows app (WebView2), through its debugging port. node .bench/trial-win.mjs <wabi-desktop.exe>
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(`${process.cwd()}/frontend/node_modules/playwright/index.mjs`).href);
const shots = process.env.SHOTS; mkdirSync(shots, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const ok = (what, yes, more = '') => console.log(yes ? 'ok  ' : 'FAIL', what, typeof more === 'string' ? more : JSON.stringify(more));
const attempt = async (what, run) => { try { const more = await run(); ok(what, more !== false && more !== null, more === true || more == null || more === false ? '' : more); } catch (error) { ok(what, false, String(error.message).split('\n').slice(0, 3).join(' ').slice(0, 400)); } };
const ps = (script) => { try { return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim(); } catch (error) { return `!${String(error.stderr).slice(0, 300)}`; } };
const WIN = `Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { public delegate bool P(IntPtr h, IntPtr l); [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool r); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h); [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
public struct R { public int l, t, r, b; } [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
public static List<string> All() { var o = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { var s = new StringBuilder(300); GetWindowText(h, s, 300); if (s.Length > 0) o.Add(h + "|" + s); } return true; }, IntPtr.Zero); return o; } }
'@;`;
const windows = () => ps(`${WIN} [W]::All()`).split(/\r?\n/).map((line) => line.split('|')).filter((one) => one.length > 1);
const screen = (name) => ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen(0,0,0,0,$i.Size); $i.Save('${shots.replaceAll('\\', '/')}/${name}.png')`);
const scratch = mkdtempSync(join(tmpdir(), 'panel-win-'));
const child = spawn(process.argv[2], [], { env: { ...process.env, PANEL_TRIAL_ARGS: '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9222 --remote-allow-origins=*', WEBVIEW2_USER_DATA_FOLDER: join(scratch, 'view'), APPDATA: join(scratch, 'roaming'), LOCALAPPDATA: join(scratch, 'local') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; });
const until = async (ready, what, timeout = 60_000) => { let last; for (const end = Date.now() + timeout; Date.now() < end; await pause(200)) { try { const answer = await ready(); if (answer) return answer; } catch (error) { last = error; } } throw new Error(`Timed out: ${what} ${last?.message ?? ''}`); };
try {
  const browser = await until(() => chromium.connectOverCDP('http://127.0.0.1:9222'), 'the debugging port', 90_000);
  const context = browser.contexts()[0]; const page = await until(() => context.pages().find((one) => /tauri/.test(one.url())), 'the main page'); page.setDefaultTimeout(30_000);
  await page.locator('.choice').first().waitFor({ timeout: 90_000 });
  await page.locator('.choice').first().click(); await page.locator('#owner-name').waitFor();
  for (const [field, words] of Object.entries({ '#community-name': 'Panel lab', '#owner-name': 'mira', '#owner-password': 'Disposable-Panel-Lab-2027!' })) await page.locator(field).fill(words);
  await page.getByRole('button', { name: /^Make it$/ }).click(); await page.getByRole('button', { name: /I know, get on with it/ }).click({ timeout: 90_000 });
  const general = page.getByRole('button', { name: /general/ }).first(); await general.click(); await page.locator('.composer__input').first().waitFor();
  for (let i = 0; i < 10; i++) { await page.locator('.composer__input').first().fill(`line ${i}`); await page.keyboard.press('Enter'); await pause(200); }
  const known = new Set(context.pages());
  await general.click({ button: 'right' }); await page.getByRole('menuitem', { name: /^Open in a new window/ }).click();
  await attempt('the window is there and the page reaches into it', () => until(() => page.evaluate(() => { const { page, marks, label } = window.__panel ?? {}; const n = page?.document.querySelectorAll('.messages .message').length; return n > 0 && { n, label, size: `${page.innerWidth}x${page.innerHeight}`, marks: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, Math.round(v - marks.pressed)])) }; }), 'messages', 15_000));
  await pause(1500); screen('a-open'); console.log('windows', JSON.stringify(windows()));
  const popup = await until(() => context.pages().find((one) => !known.has(one)), 'the panel as a page', 8000).catch((error) => { console.log('no page of its own:', error.message); return null; });
  const inPanel = (run, arg) => page.evaluate(`((page, doc, arg) => (${run})(page, doc, arg))(window.__panel.page, window.__panel.page.document, ${JSON.stringify(arg ?? null)})`);
  await attempt('styled like the page', () => inPanel((page, doc) => [getComputedStyle(doc.querySelector('.detached')).backgroundColor, getComputedStyle(doc.querySelector('.detached__title')).fontFamily.slice(0, 40), doc.styleSheets.length, document.styleSheets.length].join(' | ')));
  if (popup) {
    popup.setDefaultTimeout(8000); const field = popup.locator('.composer__input'), last = popup.locator('.messages .message').last();
    await attempt('typed by keyboard, sent', async () => { await field.click(); await popup.keyboard.type('typed in the panel'); await popup.keyboard.press('Enter'); await popup.locator('.messages .message', { hasText: 'typed in the panel' }).waitFor(); return (await field.inputValue()) === ''; });
    await attempt('a menu', async () => { await last.click({ button: 'right' }); await popup.locator('[role=menu]').waitFor(); await popup.screenshot({ path: `${shots}/b-menu.png` }); await popup.keyboard.press('Escape'); await popup.locator('[role=menu]').waitFor({ state: 'detached' }); });
    await attempt('the emoji panel', async () => { await popup.locator('.composer__tool').last().click(); await pause(1500); await popup.keyboard.type('pizza'); await pause(700); await popup.screenshot({ path: `${shots}/d-emoji.png` }); await popup.keyboard.press('Enter'); await pause(400); await popup.keyboard.press('Escape'); return field.inputValue(); });
    await attempt('suggestions (@)', async () => { await field.fill(''); await field.click(); await popup.keyboard.type('@mi'); await popup.locator('[role=listbox]').first().waitFor(); await popup.keyboard.press('Enter'); const words = await field.inputValue(); await field.fill(''); return words; });
    await attempt('a question (delete)', async () => { await last.click({ button: 'right' }); await popup.getByRole('menuitem', { name: /^Delete/ }).first().click(); await popup.locator('.w-dialog').first().waitFor(); await popup.screenshot({ path: `${shots}/e-question.png` }); await popup.keyboard.press('Escape'); await popup.locator('.w-dialog').first().waitFor({ state: 'detached' }); });
  }
  await attempt('the theme goes along', () => page.evaluate(async () => { const doc = window.__panel.page.document; document.documentElement.style.setProperty('--w-bg2', 'rgb(250, 240, 230)'); await new Promise((done) => setTimeout(done, 200)); const seen = getComputedStyle(doc.querySelector('.detached')).backgroundColor; document.documentElement.style.removeProperty('--w-bg2'); return seen === 'rgb(250, 240, 230)'; }));
  const slept = (what) => attempt(what, () => page.evaluate(async () => { const { page } = window.__panel, doc = page.document, out = { main: document.visibilityState, panel: doc.visibilityState }, begun = performance.now();
    requestAnimationFrame(() => { out.frame = Math.round(performance.now() - begun); }); setTimeout(() => { out.timer100 = Math.round(performance.now() - begun); }, 100); let n = 0, chained = 0;
    const loop = () => { if (performance.now() - begun < 2000) { n++; requestAnimationFrame(loop); } }; requestAnimationFrame(loop); const chain = () => { chained++; if (performance.now() - begun < 2000) setTimeout(chain, 50); }; setTimeout(chain, 50);
    new ResizeObserver(() => { out.resize ??= Math.round(performance.now() - begun); }).observe(doc.querySelector('.messages')); await new Promise((done) => page.setTimeout(done, 3000)); return { ...out, frames: n, chained }; }));
  await slept('pictures and timers, the main window there');
  const main = windows().find(([, name]) => /wabi/i.test(name) && !/general/.test(name)), panel = windows().find(([, name]) => /general/.test(name)); console.log('main', main, 'panel', panel);
  await attempt('the smallest', () => ps(`${WIN} $h=[IntPtr]${panel[0]}; [void][W]::MoveWindow($h, 900, 100, 60, 60, $true); Start-Sleep -m 700; $r=New-Object W+R; [void][W]::GetClientRect($h, [ref]$r); "$($r.r)x$($r.b)"`)); screen('f-thin');
  ps(`${WIN} [void][W]::MoveWindow([IntPtr]${panel[0]}, 700, 60, 480, 620, $true)`); await pause(700);
  // By the mouse: the corner at the bottom right is grabbed and pulled far past the smallest size.
  await attempt('pulled at the corner', () => ps(`${WIN} $h=[IntPtr]${panel[0]}; [void][W]::SetForegroundWindow($h); $r=New-Object W+R; [void][W]::GetWindowRect($h, [ref]$r); $x=$r.r-9; $y=$r.b-9; [void][W]::SetCursorPos($x, $y); Start-Sleep -m 300; [W]::mouse_event(2,0,0,0,[UIntPtr]::Zero); for ($i=1; $i -le 20; $i++) { [void][W]::SetCursorPos($x-$i*22, $y-$i*26); Start-Sleep -m 25 }; Start-Sleep -m 200; [W]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 500; [void][W]::GetClientRect($h, [ref]$r); "$($r.r)x$($r.b)"`)); screen('f-pulled');
  ps(`${WIN} [void][W]::MoveWindow([IntPtr]${panel[0]}, 700, 60, 480, 620, $true)`); await pause(700);
  const WINDOW = `${WIN} $h=[IntPtr]${panel[0]}; $r=New-Object W+R; function at { [void][W]::GetWindowRect($h, [ref]$r); "$($r.l),$($r.t) $($r.r-$r.l)x$($r.b-$r.t)" }; function pull($x, $y, $tx, $ty) { [void][W]::SetCursorPos($x, $y); Start-Sleep -m 300; [W]::mouse_event(2,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 150; for ($i=1; $i -le 20; $i++) { [void][W]::SetCursorPos([int]($x+($tx-$x)*$i/20), [int]($y+($ty-$y)*$i/20)); Start-Sleep -m 30 }; Start-Sleep -m 400; [W]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 900 }; [void][W]::SetForegroundWindow($h); `;
  await attempt('its style and sizes', () => ps(`${WINDOW} $c=New-Object W+R; [void][W]::GetClientRect($h, [ref]$c); "{0:x} outside $(at) inside $($c.r)x$($c.b)" -f [W]::GetWindowLong($h, -16)`));
  await attempt('moved by its header', () => ps(`${WINDOW} $a = at; pull ($r.l+200) ($r.t+18) ($r.l+120) ($r.t+98); "$a -> $(at)"`)); screen('k-moved');
  await attempt('two clicks on the header', () => ps(`${WINDOW} $a = at; [void][W]::SetCursorPos($r.l+200, $r.t+18); Start-Sleep -m 800; 1..2 | % { [W]::mouse_event(2,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 40; [W]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 80 }; Start-Sleep -m 1200; $z=[W]::IsZoomed($h); "$a -> $(at) fills the screen: $z"`)); screen('l-full');
  await attempt('two more', () => ps(`${WINDOW} $a = at; [void][W]::SetCursorPos(400, 18); Start-Sleep -m 800; 1..2 | % { [W]::mouse_event(2,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 40; [W]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -m 80 }; Start-Sleep -m 1200; $z=[W]::IsZoomed($h); "$a -> $(at) fills the screen: $z"`));
  await attempt('pulled to the left side of the screen', () => ps(`${WINDOW} $a = at; pull ($r.l+200) ($r.t+18) 0 360; "$a -> $(at)"`)); screen('m-snapped');
  await attempt('and away from it', () => ps(`${WINDOW} $a = at; pull ($r.l+200) ($r.t+18) 560 120; "$a -> $(at)"`));
  ps(`${WIN} [void][W]::MoveWindow([IntPtr]${panel[0]}, 500, 60, 480, 620, $true)`); await pause(700);
  await attempt('the right edge pulled', () => ps(`${WINDOW} $a = at; pull ($r.r-9) ($r.t+300) ($r.r-109) ($r.t+300); "$a -> $(at)"`));
  await attempt('the top edge pulled', () => ps(`${WINDOW} $a = at; pull ($r.l+200) ($r.t+1) ($r.l+200) ($r.t+61); "$a -> $(at)"`)); screen('n-edges');
  ps(`${WIN} [void][W]::MoveWindow([IntPtr]${panel[0]}, 500, 60, 480, 620, $true)`); await pause(700);
  ps(`${WIN} [void][W]::ShowWindow([IntPtr]${main[0]}, 6)`); await pause(1500);
  await slept('pictures and timers, the main window minimised');
  await attempt('a message comes while it sleeps', async () => { await inPanel((page, doc) => { const field = doc.querySelector('.composer__input'); field.focus(); field.value = 'sent while the main window sleeps'; field.dispatchEvent(new Event('input', { bubbles: true })); }); await pause(300); await inPanel((page, doc) => doc.querySelector('.composer__send').click()); await pause(2000); screen('g-asleep'); return inPanel((page, doc) => { const m = doc.querySelector('.messages'); return `${[...doc.querySelectorAll('.messages .message')].at(-1).innerText.slice(-34).replace(/\s+/g, ' ')} | from the bottom ${Math.round(m.scrollHeight - m.scrollTop - m.clientHeight)}`; }); });
  await pause(65_000); await slept('after a minute of sleep');
  ps(`${WIN} [void][W]::ShowWindow([IntPtr]${main[0]}, 9)`); await pause(1000);
  await attempt('closed by its X: words stay', async () => { await inPanel((page, doc) => { const field = doc.querySelector('.composer__input'); field.value = 'not sent yet'; field.dispatchEvent(new Event('input', { bubbles: true })); }); await pause(400); ps(`${WIN} [void][W]::PostMessage([IntPtr]${panel[0]}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)`); await pause(1500); const closed = await page.evaluate(() => window.__panel.page.closed); await general.click({ button: 'right' }); await page.getByRole('menuitem', { name: /^Open in a new window/ }).click(); await pause(2500); return `closed ${closed}, again with "${await inPanel((page, doc) => doc.querySelector('.composer__input')?.value)}"`; });
  await attempt('closed by its key', async () => { await inPanel((page, doc) => doc.querySelector('.detached__close').click()); await pause(1500); const closed = await page.evaluate(() => window.__panel.page.closed); await general.click({ button: 'right' }); await page.getByRole('menuitem', { name: /^Open in a new window/ }).click(); await pause(2500); return `closed ${closed}, windows: ${windows().map(([, name]) => name).filter((name) => /general|wabi/i.test(name)).join(' / ')}`; });
  await attempt('the main page loads again', async () => { await page.reload(); await pause(4000); return `windows: ${windows().map(([, name]) => name).filter((name) => /general|wabi/i.test(name)).join(' / ')}`; });
  screen('h-reloaded');
} catch (error) { console.error('FAIL', error); process.exitCode = 1; screen('failure'); }
console.log(log.slice(-2500)); child.kill(); process.exit();
