#!/usr/bin/env node
// Real Linux app: a chat opens in a desktop window of its own, drawn by the main one, writes, saves a
// file, goes back beside the page, and goes when the main window signs out. After that, wrong passwords:
// the app says how long to wait.
//
// Build with the sidecars staged (BUILD-NATIVE.md):
//   cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin wabi-desktop
// Run (needs WebKitWebDriver, xdotool and xprop) on any private screen, for example:
//   xvfb-run -a dbus-run-session -- node scripts/desktop-panel-windows-smoke.mjs src-tauri/target/debug/wabi-desktop
// Moving and pulling a window by the mouse is tried where a window manager runs on that screen (start one there first).
// WABI_SMOKE_SCREENSHOTS names a folder for pictures. Nothing outside this computer is reached.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Usage: node scripts/desktop-panel-windows-smoke.mjs /path/to/wabi-desktop');
const binary = resolve(process.argv[2]);
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Disposable-Panel-Windows-2026!';
const scratch = await mkdtemp(join(tmpdir(), 'wabi-panel-windows-'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
for (const name of ['data', 'config', 'cache', 'home', 'home/Downloads']) await mkdir(join(scratch, name));

const port = 47340;
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
  env: {
    ...process.env, HOME: join(scratch, 'home'), LANG: 'C.UTF-8',
    XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
    GDK_BACKEND: 'x11', TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
  },
  // A save window opens in the folder the app was started in.
  cwd: join(scratch, 'home/Downloads'), stdio: ['ignore', 'pipe', 'pipe'],
  // A group of its own, so that a failed run can end the app and its server too.
  detached: true
});
let log = '';
for (const stream of [driver.stdout, driver.stderr]) stream.on('data', (data) => { log += data; });

let session;
async function request(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const { value } = await response.json();
  if (!response.ok || value?.error) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
  return value;
}
const execute = (script, ...args) => request('POST', `/session/${session}/execute/sync`, { script, args });
const handles = () => request('GET', `/session/${session}/window/handles`);
const show = (handle) => request('POST', `/session/${session}/window`, { handle });
async function waitFor(ready, what, timeout = 20_000) {
  let last;
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    // A page on its way out answers with an error; the next try asks the new one.
    const answer = await Promise.resolve().then(ready).catch((error) => { last = error; });
    if (answer) return answer;
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message.slice(0, 200)})` : ''}`);
}
/** Press the first shown control of a kind whose words or name match. What opens comes up in the window that was pressed. */
const press = (selector, words) => waitFor(() => execute(`
  const found = [...document.querySelectorAll(arguments[0])].find((one) => new RegExp(arguments[1], 'i').test(one.getAttribute('aria-label') || one.textContent.trim()) && one.getBoundingClientRect().height && !one.disabled);
  found?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); found?.click(); return Boolean(found)`, selector, words), `${selector} "${words}"`);
const textShown = (words, timeout) => waitFor(() => execute('return document.body.innerText.includes(arguments[0])', words), `the words "${words}"`, timeout);
async function picture(name) {
  if (!pictures) return;
  await mkdir(pictures, { recursive: true });
  await writeFile(join(pictures, `${name}.png`), Buffer.from(await request('GET', `/session/${session}/screenshot`), 'base64'));
}
const step = (name) => console.log(`ok   ${name}`);

const chatOpen = () => waitFor(() => execute(`
  const box = document.querySelector('.composer__input');
  if (!box?.getBoundingClientRect().height) [...document.querySelectorAll('button')].find((one) => /general/.test(one.textContent) && one.offsetParent)?.click();
  return box?.getBoundingClientRect().height > 0 && !document.getElementById('wabi-boot-shell')`), 'the chat');
const roomMenu = () => waitFor(() => execute(`
  const room = [...document.querySelectorAll('button')].find((one) => /general/.test(one.textContent) && one.offsetParent);
  if (!document.querySelector('[role=menuitem]')) room?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 300 }));
  return [...document.querySelectorAll('[role=menuitem]')].map((one) => one.textContent.trim()).join('|')`), 'the channel’s menu');
/** Open the chat in a window from the channel's menu; answers with the window's handle. */
async function openWindow() {
  const before = new Set(await handles());
  assert.match(await roomMenu(), /Open in a new window/);
  await press('[role=menuitem]', '^Open in a new window');
  return waitFor(async () => (await handles()).find((handle) => !before.has(handle)), 'a second window');
}
/** What a native call from the window shown now ends in: 'refused: …' or 'done'. */
async function nativeCall(command, args) {
  await execute(`window.__asked = null; window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(() => { window.__asked = 'done'; }, (error) => { window.__asked = 'refused: ' + error; })`, command, args);
  return waitFor(() => execute('return window.__asked'), `an answer to ${command}`);
}
const saveWindow = () => { try { return execFileSync('xdotool', ['search', '--onlyvisible', '--name', 'Save a file from Wabi'], { encoding: 'utf8' }).trim().split('\n').at(-1); } catch { return ''; } };
/** What reached the home folder of this run. */
const saved = async () => (await readdir(join(scratch, 'home'), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && /kept/.test(entry.name)).map((entry) => join(entry.parentPath, entry.name));
/** As a save button of the app does it: a link that is never in the page. */
const pressSave = (words) => execute('const link = document.createElement("a"); link.href = URL.createObjectURL(new Blob([arguments[0]])); link.download = "kept words.txt"; link.click()', words);
async function answerSave(key) {
  const dialog = await waitFor(saveWindow, 'the save window');
  // A window that is not drawn yet takes no focus.
  await waitFor(() => { execFileSync('xdotool', ['windowfocus', dialog], { stdio: 'ignore' }); return true; }, 'the save window drawn');
  await sleep(500);
  execFileSync('xdotool', ['key', key]);
  await waitFor(() => !saveWindow(), 'the save window closed');
}
const gone = (handle) => waitFor(async () => !(await handles()).includes(handle), 'the window to close');

try {
  await waitFor(async () => (await request('GET', '/status')).ready, 'WebKit driver');
  session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 30_000 } } } })).sessionId;
  await waitFor(() => execute('return Boolean(document.querySelector(".choice")) && !document.getElementById("wabi-boot-shell")'), 'start page', 60_000);
  await waitFor(() => execute('if (!document.querySelector("#owner-name")) document.querySelector(".choice:not(:disabled)")?.click(); return Boolean(document.querySelector("#owner-name"))'), 'owner form');
  await execute('for (const [id, value] of Object.entries(arguments[0])) { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); }',
    { 'community-name': 'Panel windows', 'owner-name': 'window_tester', 'owner-password': PASSWORD });
  await press('button', '^Make it$');
  await textShown('Invite a friend', 60_000);
  await press('button', '^I know, get on with it$');
  await chatOpen();
  const main = await request('GET', `/session/${session}/window`);

  const windowsBefore = await handles();
  for (const options of [{ label: 'detached-made-by-hand', url: '/detached' }, { label: 'other', url: 'https://example.com/' }]) {
    assert.match(await nativeCall('plugin:webview|create_webview_window', { options }), /^refused: /);
    assert.match(await nativeCall('plugin:window|create', { options }), /^refused: /);
  }
  await sleep(1000);
  assert.deepEqual(await handles(), windowsBefore);
  step('the page cannot make a window by itself');

  let popout = await openWindow();
  await show(popout);
  await waitFor(() => execute('return document.querySelector(".detached__body .composer__input")?.getBoundingClientRect().height > 0'), 'the chat in the new window', 30_000);
  assert.equal(await execute('return document.querySelectorAll("input[type=password]").length'), 0);
  assert.equal(await execute('return location.href'), 'about:blank');
  step('a chat opens in a window of its own, drawn by the main one');
  const open = (await handles()).length;
  // It is a part of the main page and can do what that one can, so no other page may get in there.
  for (const other of ['https://example.com/', 'tauri://localhost/detached', 'data:text/html,other']) {
    await execute('location.href = arguments[0]', other);
    await sleep(700);
    assert.equal(await execute('return location.href'), 'about:blank', other);
  }
  for (const other of ['https://example.com/', 'about:blank']) assert.equal(await execute('return Boolean(window.open(arguments[0]))', other), false, other);
  assert.equal((await handles()).length, open);
  assert.equal(await execute('return document.querySelectorAll(".detached__body .composer__input").length'), 1);
  step('that window shows no other page and opens none');
  const xdotool = (...words) => execFileSync('xdotool', words, { encoding: 'utf8' }).trim();
  const frame = () => xdotool('search', '--onlyvisible', '--name', '^#?general').split('\n').at(-1);
  const pageSize = (width, height, what) => waitFor(async () => (await execute('return `${innerWidth} ${innerHeight}`')) === `${width} ${height}`, what);
  const corner = () => xdotool('getwindowgeometry', '--shell', frame()).match(/X=.*\nY=.*/)[0];
  await pageSize(460, 720, 'a window as narrow as a panel');
  xdotool('windowsize', frame(), '100', '100');
  await pageSize(220, 200, 'the smallest window');
  await picture('chat-window-smallest');
  // Its header is the title bar, as in the main window: both keys and some of the name are there also at 220.
  const bar = () => execute(`const box = (one) => { const { left, right, top, bottom } = one.getBoundingClientRect(); return { left, right, top, bottom }; };
    const head = document.querySelector('.detached__head'); return { head: box(head), name: box(head.querySelector('.w-panel__name')), keys: [...head.querySelectorAll('button')].map((one) => ({ ...box(one), name: one.getAttribute('aria-label') })) }`);
  const thin = await bar();
  assert.deepEqual(thin.keys.map((key) => key.name), ['Put back beside the page', 'Close']);
  for (const key of thin.keys) assert.ok(key.left > thin.name.right && key.right <= 220 && key.bottom <= thin.head.bottom, JSON.stringify(thin));
  assert.ok(thin.name.right - thin.name.left > 40 && thin.head.bottom <= 37, JSON.stringify(thin));
  xdotool('windowsize', frame(), '520', '600');
  xdotool('windowmove', frame(), '90', '70');
  await pageSize(520, 600, 'the window in another size');
  await sleep(1000);
  const managed = () => { try { return /window id/.test(execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { encoding: 'utf8' })); } catch { return false; } };
  if (managed()) {
    const id = frame(), size = () => execute('return [innerWidth, innerHeight]'), place = () => corner().match(/-?\d+/g).map(Number);
    const taken = execFileSync('xprop', ['-id', id, '_NET_FRAME_EXTENTS', '_MOTIF_WM_HINTS'], { encoding: 'utf8' });
    assert.match(taken, /_MOTIF_WM_HINTS\S* = 0x2, 0x0, 0x0,/, `a title bar of the system over our own: ${taken}`);
    const close = (is, wanted) => is.every((one, side) => Math.abs(one - wanted[side]) <= 12);
    /** Press there in the window, move that far, let go. */
    const pull = async (x, y, right, down) => {
      const [left, top] = place();
      xdotool('mousemove', `${left + x}`, `${top + y}`, 'mousedown', '1');
      for (let part = 1; part <= 12; part++) { xdotool('mousemove', `${Math.round(left + x + right * part / 12)}`, `${Math.round(top + y + down * part / 12)}`); await sleep(30); }
      await sleep(150);
      xdotool('mouseup', '1');
    };
    const [left, top] = place();
    await pull(160, 18, 90, 60);
    await waitFor(() => close(place(), [left + 90, top + 60]), 'the window pulled by its header', 5_000).catch((error) => { throw new Error(`${error.message}: ${[left, top]} ${place()}`); });
    await pageSize(520, 600, 'its size, after it was moved');
    for (const [x, y, right, down, wanted] of [[518, 300, 70, 0, [590, 600]], [300, 598, 0, 50, [590, 650]], [1, 300, 60, 0, [530, 650]]]) {
      await pull(x === 1 ? x : x + (await size())[0] - 520, y + (x === 300 ? (await size())[1] - 600 : 0), right, down);
      await waitFor(async () => close(await size(), wanted), `the edge at ${x}, ${y} pulled to ${wanted}`, 5_000).catch(async (error) => { throw new Error(`${error.message}: ${await size()}`); });
    }
    /** Whether two clicks there fill the screen. Two more give the window its size back then. */
    const fills = async (one, x) => {
      const box = () => xdotool('getwindowgeometry', '--shell', one).match(/-?\d+/g).map(Number).slice(1);
      const twice = async () => { const [left, top] = box(); await sleep(600); xdotool('mousemove', `${left + x}`, `${top + 18}`, 'click', '--repeat', '2', '--delay', '90', '1'); await sleep(1500); };
      xdotool('windowactivate', one);
      const before = box();
      await twice();
      const after = box();
      if (after[2] < before[2] + 40 && after[3] < before[3] + 40) return false;
      await twice();
      assert.ok(close(box(), before), `its size back: ${before}, not ${box()}`);
      return true;
    };
    // KDE's window manager on X11 swallows the second click, in the main window too.
    const mainFills = await fills(xdotool('search', '--onlyvisible', '--name', '^Wabi').split('\n').at(-1), 400);
    assert.equal(await fills(id, 160), mainFills, 'two clicks on the header do what they do on the main window’s title bar');
    xdotool('windowsize', id, '520', '600');
    xdotool('windowmove', id, '90', '70');
    await pageSize(520, 600, 'the window in another size again');
    await sleep(1000);
    step(`its header moves it, its edges pull, and two clicks ${mainFills ? 'fill the screen' : 'do nothing, as in the main window'}`);
  } else console.log('--   not tried, no window manager here: moving and pulling it by the mouse');
  const stood = corner();
  step('it opens 460 wide and goes down to 220 by 200');
  // On the keyboard: the driver finds nothing in there that the main page made.
  await execute('document.querySelector(".composer__input").focus()');
  xdotool('windowfocus', frame());
  await sleep(500);
  xdotool('type', '--delay', '30', 'written in its own window');
  xdotool('key', 'Return');
  await waitFor(() => execute('return [...document.querySelectorAll(".message")].some((one) => one.textContent.includes("written in its own window"))'), 'the message in the new window');
  await picture('chat-window');
  await show(main);
  await textShown('written in its own window');
  step('what is written there arrives in the main window');

  // What is pressed in there runs in the main page, where the driver is now.
  await pressSave('words to keep, สวัสดี');
  await answerSave('Escape');
  await sleep(1000);
  assert.deepEqual(await saved(), []);
  assert.doesNotMatch(await execute('return document.body.innerText'), /could not be saved|couldn’t be saved/i);
  await pressSave('words to keep, สวัสดี');
  await answerSave('Return');
  await show(popout);
  await textShown('The file is saved.');
  await picture('chat-window-saved');
  const [file] = await saved();
  assert.equal(await readFile(file, 'utf8'), 'words to keep, สวัสดี');
  step('a save there opens the save window of the app');

  await press('button', 'beside');
  await gone(popout);
  await show(main);
  await waitFor(() => execute('return document.querySelector(".right-panel .composer__input")?.getBoundingClientRect().height > 0'), 'the chat beside the page');
  await picture('chat-beside');
  step('it goes back beside the page and its window closes');

  popout = await openWindow();
  await show(popout);
  await waitFor(() => execute('return document.querySelector(".detached__body .composer__input")?.getBoundingClientRect().height > 0'), 'the chat in a window again', 30_000);
  await pageSize(520, 600, 'the size it had last');
  // Mint's window manager is now and then off by the width of its own frame.
  const near = () => { const [there, before] = [corner(), stood].map((one) => one.match(/-?\d+/g).map(Number)); return there.every((at, side) => Math.abs(at - before[side]) <= 12); };
  await waitFor(near, `the place it had last: ${stood}, not ${corner()}`, 5_000);
  step('it opens again in the size and at the place it had last');

  const [x, y] = corner().match(/-?\d+/g).map(Number), { keys } = await bar();
  xdotool('mousemove', `${Math.round(x + (keys[1].left + keys[1].right) / 2)}`, `${Math.round(y + (keys[1].top + keys[1].bottom) / 2)}`, 'click', '1');
  await gone(popout);
  await show(main);
  popout = await openWindow();
  await show(popout);
  await waitFor(() => execute('return document.querySelector(".detached__body .composer__input")?.getBoundingClientRect().height > 0'), 'the chat in a window a third time', 30_000);
  xdotool('windowfocus', frame());
  await sleep(500);
  xdotool('key', 'ctrl+w');
  await gone(popout);
  await show(main);
  assert.ok(xdotool('search', '--onlyvisible', '--name', '^Wabi'), 'the main window went instead');
  step('its own key closes it, and so does Ctrl+W, which leaves the main window alone');
  popout = await openWindow();
  await show(main);
  await press('button', '^Settings$');
  await press('.settings-signout', '');
  await press('[role=alertdialog] button', '^Sign out$');
  await waitFor(() => execute('return Boolean(document.querySelector("input[type=password]"))'), 'the sign-in page', 60_000);
  await gone(popout);
  step('signing out closes the window too');

  await show(main);
  const said = async () => (await execute('return document.body.innerText')).match(/Too many wrong passwords were tried here\. Wait [^.]+, then try again\./)?.[0];
  let wait;
  for (let tries = 0; tries < 15 && !wait; tries++) {
    await execute(`for (const [selector, value] of [['input[autocomplete="username"]', 'window_tester'], ['input[type="password"]', 'wrong ' + arguments[0]]]) { const input = document.querySelector(selector); if (!input) continue; input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }
      document.querySelector('input[type="password"]').closest('form').requestSubmit()`, tries);
    await sleep(1200);
    wait = await said();
  }
  assert.ok(wait, 'no wait was shown');
  await picture('password-wait');
  step(`after wrong passwords the app says: ${wait}`);
  console.log('PASS: panels open in desktop windows of their own, signed in, and go back');
} catch (error) {
  const shot = session && await request('GET', `/session/${session}/screenshot`).catch(() => null);
  if (shot) await writeFile(join(scratch, 'failure.png'), Buffer.from(shot, 'base64'));
  await writeFile(join(scratch, 'driver.log'), log);
  console.error(`FAIL: ${error.message}\nEvidence: ${scratch}`);
  process.exitCode = 1;
} finally {
  if (session) {
    await execute('window.__TAURI_INTERNALS__?.invoke("host_quit").catch(() => {})').catch(() => {});
    await request('DELETE', `/session/${session}`).catch(() => {});
  }
  try { process.kill(-driver.pid); } catch { /* all of it has ended */ }
}
