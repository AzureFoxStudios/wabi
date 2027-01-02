#!/usr/bin/env node
// Real Linux app: a chat opens in a desktop window of its own, drawn by the main one, writes, saves a
// file, goes back beside the page, and goes when the main window signs out. After that, wrong passwords:
// the app says how long to wait.
//
// Build with the sidecars staged (BUILD-NATIVE.md):
//   cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin wabi-desktop
// Run (needs WebKitWebDriver and xdotool) on any private screen, for example:
//   xvfb-run -a dbus-run-session -- node scripts/desktop-panel-windows-smoke.mjs src-tauri/target/debug/wabi-desktop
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
  xdotool('windowsize', frame(), '520', '600');
  xdotool('windowmove', frame(), '90', '70');
  await pageSize(520, 600, 'the window in another size');
  await sleep(1000);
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
