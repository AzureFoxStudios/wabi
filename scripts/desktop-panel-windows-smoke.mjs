#!/usr/bin/env node
// Real Linux app: a chat opens in a desktop window of its own, signed in without asking, writes,
// goes back beside the page, and stops when the main window signs out.
//
// Build with the sidecars staged (BUILD-NATIVE.md):
//   cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin wabi-desktop
// Run (needs WebKitWebDriver) on any private screen, for example:
//   xvfb-run -a dbus-run-session -- node scripts/desktop-panel-windows-smoke.mjs src-tauri/target/debug/wabi-desktop
// WABI_SMOKE_SCREENSHOTS names a folder for pictures. Nothing outside this computer is reached.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Usage: node scripts/desktop-panel-windows-smoke.mjs /path/to/wabi-desktop');
const binary = resolve(process.argv[2]);
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Disposable-Panel-Windows-2026!';
const scratch = await mkdtemp(join(tmpdir(), 'wabi-panel-windows-'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
for (const name of ['data', 'config', 'cache', 'home']) await mkdir(join(scratch, name));

const port = 47340;
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
  env: {
    ...process.env, HOME: join(scratch, 'home'), LANG: 'C.UTF-8',
    XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
    TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
  },
  stdio: ['ignore', 'pipe', 'pipe'],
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
/** Click the first shown control of a kind whose words or name match. */
const press = (selector, words) => waitFor(() => execute(`
  const found = [...document.querySelectorAll(arguments[0])].find((one) => new RegExp(arguments[1], 'i').test(one.getAttribute('aria-label') || one.textContent.trim()) && one.getBoundingClientRect().height && !one.disabled);
  found?.click(); return Boolean(found)`, selector, words), `${selector} "${words}"`);
const textShown = (words, timeout) => waitFor(() => execute('return document.body.innerText.includes(arguments[0])', words), `the words "${words}"`, timeout);
async function type(selector, text) {
  const element = await request('POST', `/session/${session}/element`, { using: 'css selector', value: selector });
  await request('POST', `/session/${session}/element/${Object.values(element)[0]}/value`, { text });
}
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
const gone = (handle) => waitFor(async () => !(await handles()).includes(handle), 'the window to close');

try {
  await waitFor(async () => (await request('GET', '/status')).ready, 'WebKit driver');
  session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 30_000 } } } })).sessionId;
  await waitFor(() => execute('return document.body.innerText.includes("My communities") && !document.getElementById("wabi-boot-shell")'), 'start page', 60_000);
  await press('button', '^Host a community$');
  await waitFor(() => execute('document.querySelector(".mode-choice")?.click(); return Boolean(document.querySelector("#owner-name"))'), 'owner form');
  await execute('for (const [id, value] of Object.entries(arguments[0])) { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); }',
    { 'community-name': 'Panel windows', 'owner-name': 'window_tester', 'owner-password': PASSWORD, 'owner-confirm': PASSWORD });
  await press('button', '^Host Server$');
  await textShown('Invite a friend', 60_000);
  await press('button', '^Open community$');
  await press('button', '^Skip set-up$');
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
  step('a chat opens in a window of its own, already signed in');
  const open = (await handles()).length;
  assert.match(await nativeCall('open_panel_window', { panel: 'users', server: 'http://127.0.0.1:1', title: 'x', wide: false }), /^refused: /);
  assert.equal((await handles()).length, open);
  step('that window cannot open another one');
  await type('.composer__input', 'written in its own window\uE007');
  await waitFor(() => execute('return [...document.querySelectorAll(".message")].some((one) => one.textContent.includes("written in its own window"))'), 'the message in the new window');
  await picture('chat-window');
  await show(main);
  await textShown('written in its own window');
  step('what is written there arrives in the main window');

  await show(popout);
  await press('button', 'beside');
  await gone(popout);
  await show(main);
  await waitFor(() => execute('return document.querySelector(".right-panel .composer__input")?.getBoundingClientRect().height > 0'), 'the chat beside the page');
  await picture('chat-beside');
  step('it goes back beside the page and its window closes');

  popout = await openWindow();
  await show(popout);
  await waitFor(() => execute('return document.querySelector(".detached__body .composer__input")?.getBoundingClientRect().height > 0'), 'the chat in a window again', 30_000);
  await show(main);
  await press('button', '^Settings$');
  await press('.settings-signout', '');
  await press('[role=alertdialog] button', '^Sign out$');
  await waitFor(() => execute('return Boolean(document.querySelector("input[type=password]"))'), 'the sign-in page', 60_000);
  await show(popout);
  await waitFor(() => execute('return Boolean(document.querySelector(".detached__stop"))'), 'the stopped window', 30_000);
  assert.equal(await execute('return document.querySelectorAll(".composer__input").length'), 0);
  await picture('stopped-window');
  await press('.detached__stop button', '^Close');
  await gone(popout);
  step('signing out stops the window too, which says so and can be closed');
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
