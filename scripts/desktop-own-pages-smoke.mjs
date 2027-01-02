#!/usr/bin/env node
// Real Linux window: links leave for the browser, other sites get no native command.
//
// Build (the extra configuration adds two pop-out windows, one on Wabi's page
// and one on another site; the sidecars must be staged, see BUILD-NATIVE.md):
//   TAURI_CONFIG="$(cat src-tauri/tauri.ownpagestest.conf.json)" cargo build --locked \
//     --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin wabi-desktop
// Run (needs WebKitWebDriver and xdotool):
//   xvfb-run -a -s '-screen 0 2400x1200x24' dbus-run-session -- \
//     node scripts/desktop-own-pages-smoke.mjs src-tauri/target/debug/wabi-desktop
//
// No real site is reached: "the browser" is a stand-in `xdg-open` that writes
// down its argument, "another site" is a page served here, and the webview's
// proxy is a closed port, for the run in which a link does take the app away.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Usage: node scripts/desktop-own-pages-smoke.mjs /path/to/wabi-desktop');
const binary = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, '..');
const OUTSIDE_PORT = 47311; // also in src-tauri/tauri.ownpagestest.conf.json
const OUTSIDE = `http://127.0.0.1:${OUTSIDE_PORT}`;
const SOURCE = 'https://github.com/AzureFoxStudios/wabi';
// Wabi's own words, or Tauri's: since 2.11.1 it turns another site away before Wabi is asked.
const REFUSED = /only to Wabi's own page|not allowed by ACL/;
const scratch = await mkdtemp(join(tmpdir(), 'wabi-own-pages-'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Every registered command, so a new one is covered without touching this file.
const library = await readFile(join(root, 'src-tauri/src/lib.rs'), 'utf8');
const commands = library.match(/generate_handler!\[([^\]]+)\]/)[1].split(',').map((name) => name.trim().split('::').pop()).filter(Boolean);
assert.ok(commands.length > 40, 'the command list was found');

const failures = [];
function check(name, passed, detail = '') {
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || !detail ? '' : `: ${detail}`}`);
  if (!passed) failures.push(name);
}

// The other site. Each page tries every command and reports the answers.
const reports = new Map();
const outsidePage = (body) => `<!doctype html><title>Another site</title><script>
const ask = (command, args) => Promise.race([
  window.__TAURI_INTERNALS__.invoke(command, args).then(() => 'ANSWERED', (error) => 'error: ' + error),
  new Promise((done) => setTimeout(() => done('no answer'), 4000))]);
${body}</script>`;
const site = createServer(async (request, response) => {
  if (request.method === 'POST') {
    let text = '';
    for await (const part of request) text += part;
    reports.set(request.url, JSON.parse(text));
    return response.end();
  }
  response.setHeader('content-type', 'text/html');
  if (request.url === '/leaving') {
    // The policy blocks Tauri's fetch channel, so the calls take the other
    // way in, where only the window's address tells who is asking.
    response.setHeader('content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'");
    return response.end(outsidePage(`(async () => {
      await ask('get_platform');
      location.href = 'tauri://localhost/privacy';
      const call = () => window.__TAURI_INTERNALS__.invoke('open_external_url', { url: 'https://leaving.invalid/' }).catch(() => {});
      for (let round = 0; round < 400; round++) { call(); await new Promise((next) => setTimeout(next, 0)); }
    })();`));
  }
  response.end(outsidePage(`(async () => {
    const answers = {};
    for (const command of ${JSON.stringify(commands)}) answers[command] = await ask(command, command === 'open_external_url' ? { url: 'https://outside.invalid/' } : {});
    await fetch(location.pathname, { method: 'POST', body: JSON.stringify(answers) });
  })();`));
});
await new Promise((done) => site.listen(OUTSIDE_PORT, '127.0.0.1', done));

const openedFile = join(scratch, 'opened.txt');
await writeFile(openedFile, '');
await mkdir(join(scratch, 'bin'));
await writeFile(join(scratch, 'bin/xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openedFile}'\n`, { mode: 0o755 });
const opened = async () => (await readFile(openedFile, 'utf8')).split('\n').filter(Boolean);
const openedSite = async (site) => (await opened()).some((address) => address.split('/')[2] === site);
async function newlyOpened(action, wait = 3000) {
  const before = (await opened()).length;
  await action();
  for (const end = Date.now() + wait; Date.now() < end && (await opened()).length === before;) await sleep(100);
  await sleep(300); // a second opening of the same link would be a fault too
  return (await opened()).slice(before);
}

for (const name of ['data', 'config', 'cache']) await mkdir(join(scratch, name));
const port = OUTSIDE_PORT + 1;
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
  env: {
    ...process.env, PATH: `${join(scratch, 'bin')}:${process.env.PATH}`,
    XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
    GDK_BACKEND: 'x11', TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
  },
  stdio: ['ignore', 'pipe', 'pipe']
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
const invoke = (command, args = {}) => request('POST', `/session/${session}/execute/async`, {
  script: 'const done = arguments[2]; window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then((value) => done({ value }), (error) => done({ refused: String(error) }));',
  args: [command, args]
});
async function waitFor(ready, what, timeout = 20_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    // A page on its way out answers with an error; the next try asks the new one.
    if (await Promise.resolve().then(ready).catch(() => false)) return;
  }
  throw new Error(`Timed out: ${what}`);
}
const here = () => request('GET', `/session/${session}/url`);
async function go(address) {
  await execute('location.assign(arguments[0])', address).catch(() => {});
  await waitFor(async () => (await here()).startsWith(address) && execute('return document.readyState === "complete"'), `page ${address}`);
}
/** A real click, by the driver. */
async function click(selector) {
  const element = await request('POST', `/session/${session}/element`, { using: 'css selector', value: selector });
  await request('POST', `/session/${session}/element/${Object.values(element)[0]}/click`, {});
}
const button = (text) => waitFor(() => execute('const found = [...document.querySelectorAll("button")].find((one) => one.textContent.trim() === arguments[0] && !one.disabled); found?.click(); return Boolean(found)', text), `button ${text}`);
function allRefused(name, report) {
  const answered = Object.entries(report ?? { 'no report': '' }).filter(([, answer]) => !REFUSED.test(answer));
  check(name, answered.length === 0, answered.map(([command, answer]) => `${command} → ${String(answer).slice(0, 60)}`).join('; '));
}

try {
  await waitFor(async () => (await request('GET', '/status')).ready, 'WebKit driver');
  session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 30_000 } } } })).sessionId;
  await waitFor(() => execute('return Boolean(document.querySelector(".choice")) && !document.getElementById("wabi-boot-shell")'), 'start page', 60_000);

  // Pop-out on another site.
  await waitFor(() => reports.has('/pop-out'), 'report of the outside pop-out', 60_000).catch(() => {});
  allRefused('a pop-out on another site is refused every command', reports.get('/pop-out'));

  // Main window on Wabi's own page.
  check('the main window gets its commands', (await invoke('get_platform')).value === 'linux' && 'value' in (await invoke('voice_capabilities')));
  await go('tauri://localhost/privacy');
  const link = `a[href="${SOURCE}"]`;
  await waitFor(() => execute('return Boolean(document.querySelector(arguments[0])) && !document.getElementById("wabi-boot-shell")', link), 'link without a target');
  await execute('document.querySelector(arguments[0]).scrollIntoView({ block: "center" })', link);
  const spot = await execute('const at = document.querySelector(arguments[0]).getBoundingClientRect(); const bar = document.querySelector(".desktop-titlebar")?.getBoundingClientRect().height ?? 0; return { x: at.x + at.width / 2, y: at.y + at.height / 2 - bar, scroll: scrollY }', link);

  // Pop-out on Wabi's page: same page and size, so the link is at the same spot,
  // less the title bar that only the main window draws itself.
  assert.equal(spot.scroll, 0, 'the link is visible without scrolling');
  const popOut = execFileSync('xdotool', ['search', '--name', "Pop-out on Wabi's page"], { encoding: 'utf8' }).trim().split('\n').pop();
  const fromPopOut = await newlyOpened(() => execFileSync('xdotool', ['mousemove', '--window', popOut, String(Math.round(spot.x)), String(Math.round(spot.y)), 'click', '1']));
  check('a link in a pop-out opens in the browser', fromPopOut.join() === SOURCE, JSON.stringify(fromPopOut));

  const plain = await newlyOpened(() => click(link));
  check('a link without a target opens in the browser', plain.join() === SOURCE, JSON.stringify(plain));
  await sleep(500);
  check('and the app stays where it was', (await here()) === 'tauri://localhost/privacy', await here());
  if ((await here()) !== 'tauri://localhost/privacy') await go('tauri://localhost/privacy');
  const byScript = await newlyOpened(() => execute('window.open("https://script.invalid/", "_blank", "noopener")'));
  check('window.open to another site opens in the browser', byScript.join() === 'https://script.invalid/', JSON.stringify(byScript));

  // Another site in the main window.
  await go(`${OUTSIDE}/main`);
  await waitFor(() => reports.has('/main'), 'report of the outside page', 60_000).catch(() => {});
  allRefused('another site in the main window is refused every command', reports.get('/main'));
  await execute('location.assign("/leaving")').catch(() => {});
  await waitFor(async () => (await here()) === 'tauri://localhost/privacy' && execute('return document.readyState === "complete"'), 'back on our page');
  await sleep(500);
  check('nor while it is on its way to our page', !(await openedSite('leaving.invalid')));
  check('no address of the other site was opened', !(await openedSite('outside.invalid')));
  check('our page gets its commands again', (await invoke('get_platform')).value === 'linux');

  // A message in a real community on this computer.
  await go('tauri://localhost/');
  await waitFor(() => execute('if (!document.querySelector("#owner-name")) document.querySelector(".choice:not(:disabled)")?.click(); return Boolean(document.querySelector("#owner-name"))'), 'owner form');
  await execute('for (const [id, value] of Object.entries(arguments[0])) { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); }',
    { 'community-name': 'Link test', 'owner-name': 'link_tester', 'owner-password': 'Disposable-Links-2026!' });
  await button('Make it');
  await waitFor(() => execute('return document.body.innerText.includes("Invite a friend")'), 'community ready', 60_000);
  await button('I know, get on with it');
  // It leads into the first room. Should the Welcome page take that away again, open it anew.
  await waitFor(() => execute('const room = [...document.querySelectorAll("button")].find((one) => /general/.test(one.textContent) && one.offsetParent); if (!document.querySelector(".composer__input")) room?.click(); return document.querySelector(".composer__input")?.getBoundingClientRect().height > 0 && !document.getElementById("wabi-boot-shell")'), 'message box');
  await click('.composer__input');
  const box = await request('POST', `/session/${session}/element`, { using: 'css selector', value: '.composer__input' });
  await request('POST', `/session/${session}/element/${Object.values(box)[0]}/value`, { text: '[a site](https://message.invalid/page?x=1)\uE007' });
  const inMessage = 'a[href="https://message.invalid/page?x=1"]';
  await waitFor(() => execute('return Boolean(document.querySelector(arguments[0]))', inMessage), 'the link in the message');
  const fromMessage = await newlyOpened(() => click(inMessage));
  check('a link in a message opens in the browser, once', fromMessage.join() === 'https://message.invalid/page?x=1', JSON.stringify(fromMessage));
} catch (error) {
  check('the run finished', false, error.message);
  const shot = session && await request('GET', `/session/${session}/screenshot`).catch(() => null);
  if (shot) await writeFile(join(scratch, 'failure.png'), Buffer.from(shot, 'base64'));
} finally {
  if (session) {
    await go('tauri://localhost/').catch(() => {});
    await invoke('host_quit').catch(() => {});
    await request('DELETE', `/session/${session}`).catch(() => {});
  }
  driver.kill();
  site.closeAllConnections();
  site.close();
  await writeFile(join(scratch, 'driver.log'), log);
}
console.log(`${failures.length ? 'FAILED' : 'PASS'} desktop own pages. Evidence: ${scratch}`);
process.exitCode = failures.length ? 1 : 0;
