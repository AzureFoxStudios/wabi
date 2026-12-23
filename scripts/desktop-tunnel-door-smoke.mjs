#!/usr/bin/env node
// Real Linux window, real Tailcat tunnel, real local server: the door on this
// computer (http://127.0.0.1:<port>) answers the Wabi app and nobody else until
// the person's switch lets other programs in, and the app works through it.
//
// Build the app as desktop-own-pages-smoke.mjs says (its extra configuration adds
// the pop-out window that is tried here; without it that part is left out), and the
// server with `cargo build -p wabi-server`. Then:
//   WABI_TAILCAT_BINARY=/path/to/tailcat xvfb-run -a -s '-screen 0 1400x1000x24' \
//     dbus-run-session -- node scripts/desktop-tunnel-door-smoke.mjs src-tauri/target/debug/wabi-desktop
// Tailcat brings its own relay on this computer (TS_DEBUG_TAILCAT_LOCAL_DERP), so
// nothing leaves it. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { emptyServer } from '../frontend/scripts/disposable-server.mjs';

assert.ok(process.argv[2] && process.env.WABI_TAILCAT_BINARY, 'Usage: WABI_TAILCAT_BINARY=… node scripts/desktop-tunnel-door-smoke.mjs /path/to/wabi-desktop');
const binary = resolve(process.argv[2]);
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Disposable-Tunnel-2026!';
const SWITCH = 'Let other programs on this computer use private access';
const scratch = await mkdtemp(join(tmpdir(), 'wabi-tunnel-door-'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const failures = [];
function check(name, passed, detail = '') {
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || !detail ? '' : `: ${detail}`}`);
  if (!passed) failures.push(name);
}
for (const name of ['bin', 'data', 'config', 'cache', 'home', 'home/Downloads', 'server-config']) await mkdir(join(scratch, name));
await writeFile(join(scratch, 'opened.txt'), '');
await writeFile(join(scratch, 'bin/xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${join(scratch, 'opened.txt')}'\n`, { mode: 0o755 });
const opened = async () => (await readFile(join(scratch, 'opened.txt'), 'utf8')).split('\n').filter(Boolean);

const server = await emptyServer({ env: { WABI_TAILCAT_BINARY: process.env.WABI_TAILCAT_BINARY, TS_DEBUG_TAILCAT_LOCAL_DERP: '1', XDG_CONFIG_HOME: join(scratch, 'server-config'), HOME: join(scratch, 'home'), WABI_CORS_ORIGINS: 'tauri://localhost' } });
async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const raw = body instanceof Uint8Array;
  const response = await fetch(`${server.origin}/api${path}`, {
    method, headers: { ...(raw || body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body)
  });
  const answer = await response.json().catch(() => null);
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(answer)}`);
  return answer;
}

const port = 47340;
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
  env: {
    ...process.env, PATH: `${join(scratch, 'bin')}:${process.env.PATH}`, HOME: join(scratch, 'home'), LANG: 'C.UTF-8', RUST_LOG: 'debug',
    XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
    GDK_BACKEND: 'x11', TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
  },
  cwd: join(scratch, 'home/Downloads'), stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
for (const stream of [driver.stdout, driver.stderr]) stream.on('data', (data) => { log += data; });

let session;
async function request(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(40_000) });
  const { value } = await response.json();
  if (!response.ok || value?.error) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
  return value;
}
const execute = (script, ...args) => request('POST', `/session/${session}/execute/sync`, { script, args });
const promised = (script, ...args) => request('POST', `/session/${session}/execute/async`, {
  script: `const done = arguments[arguments.length - 1], given = [...arguments].slice(0, -1); (async (...args) => { ${script} })(...given).then((value) => done({ value }), (error) => done({ error: String(error) }));`, args
}).then((answer) => { if (answer.error) throw new Error(answer.error); return answer.value; });
const invoke = (command, args = {}) => promised('return await window.__TAURI_INTERNALS__.invoke(args[0], args[1])', command, args);
async function waitFor(ready, what, timeout = 20_000) {
  let last;
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
    const answer = await Promise.resolve().then(ready).catch((error) => { last = error; return false; });
    if (answer) return answer;
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message.slice(0, 200)})` : ''}`);
}
const soon = (ready, timeout = 8000) => waitFor(ready, '', timeout).catch(() => false);
const textOf = (selector) => execute('return document.querySelector(arguments[0])?.innerText ?? ""', selector);
async function click(selector) {
  await execute('document.querySelector(arguments[0])?.scrollIntoView({ block: "center" })', selector);
  const element = await request('POST', `/session/${session}/element`, { using: 'css selector', value: selector });
  await request('POST', `/session/${session}/element/${Object.values(element)[0]}/click`, {});
}
async function type(selector, text) {
  const box = await request('POST', `/session/${session}/element`, { using: 'css selector', value: selector });
  await request('POST', `/session/${session}/element/${Object.values(box)[0]}/value`, { text });
}
const button = (text, within = '') => waitFor(() => execute('const found = [...document.querySelectorAll(arguments[1] + " button")].find((one) => one.textContent.trim() === arguments[0] && !one.disabled); found?.click(); return Boolean(found)', text, within), `button ${text}`);
async function picture(name) {
  if (!pictures) return;
  await mkdir(pictures, { recursive: true });
  await writeFile(join(pictures, `${name}.png`), Buffer.from(await request('GET', `/session/${session}/screenshot`), 'base64'));
}
async function say(text) {
  await openRoom();
  await click('.composer__input');
  await type('.composer__input', `${text}\uE007`);
}
/** A new owner is taken to the Welcome page once, some moments after the room was there. */
async function openRoom() { await roomOnce(); await sleep(400); await roomOnce(); }
const roomOnce = () => waitFor(() => execute('const skip = [...document.querySelectorAll(".owner-setup button")].find((one) => one.textContent.trim() === "Skip set-up"); skip?.click(); const room = [...document.querySelectorAll("button")].find((one) => /general/.test(one.textContent) && one.offsetParent); if (!document.querySelector(".composer__input")?.getBoundingClientRect().height) room?.click(); return document.querySelector(".composer__input")?.getBoundingClientRect().height > 0 && !document.getElementById("wabi-boot-shell")'), 'the message box', 40_000);
async function openCard() {
  await execute('if (!window.__warned) { window.__warned = []; addEventListener("error", (event) => __warned.push("ERROR " + event.message)); addEventListener("unhandledrejection", (event) => __warned.push("REJECTED " + (event.reason?.stack ?? event.reason))); const wasError = console.error; console.error = (...all) => { __warned.push(all.map((one) => one?.stack ?? String(one)).join(" ").slice(0, 600)); wasError(...all); }; const before = console.warn; console.warn = (...all) => { __warned.push(all.map(String).join(" ")); before(...all); }; }');
  // Settings can go back to its first page once while it loads: the card has to stay.
  await waitFor(async () => {
    const there = () => execute('return Boolean(document.querySelector("#tailcat-title"))');
    if (!(await execute('return Boolean(document.querySelector(".wabi-settings-modal"))'))) {
      await execute('document.querySelector(\'[aria-label="Settings"]\').click()');
      await sleep(700);
    }
    if (!(await there())) await execute('document.getElementById("settings-tab-privacy")?.click()');
    await sleep(500);
    return there();
  }, 'the card', 30_000);
  await execute('document.querySelector("#tailcat-title").scrollIntoView({ block: "start" })');
}
const closeSettings = () => execute('document.querySelector(".wabi-settings-modal .settings-close")?.click()');
/** Every request the page made to the door, by the address it really went to. */
const requests = () => execute('return performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => /^(http|ws):\\/\\/127\\.0\\.0\\.1:/.test(name))');
const keptRequests = [];
async function keepRequests() { keptRequests.push(...await requests()); await execute('performance.clearResourceTimings(); performance.setResourceTimingBufferSize(5000)'); }

function png(color) {
  const part = (kind, data) => { const body = Buffer.concat([Buffer.from(kind), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(64, 0); head.writeUInt32BE(64, 4); head.set([8, 2], 8);
  const rows = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from(color))])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
function wav() {
  const out = Buffer.alloc(44 + 8000); out.write('RIFF', 0); out.writeUInt32LE(8036, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24); out.writeUInt32LE(8000, 28); out.writeUInt16LE(1, 32); out.writeUInt16LE(8, 34); out.write('data', 36); out.writeUInt32LE(8000, 40); out.fill(128, 44);
  return out;
}
/** What another program on this computer gets: a request of its own, with nothing but what it says. */
function ask(address, headers = {}) {
  return new Promise((done, failed) => {
    httpGet(address, { headers, agent: false, timeout: 15_000 }, (response) => {
      let body = '';
      response.on('data', (part) => { body += part; }).on('end', () => done({ status: response.statusCode, body }));
    }).on('error', failed);
  });
}
const curl = (address) => new Promise((done) => execFile('curl', ['-sS', '--noproxy', '*', '-m', '15', '-w', '\n%{http_code}', address], (_error, out) => done(out)));
/** Files that hold the text, by name. */
async function filesWith(text, folder) {
  const found = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await stat(path)).size < 50_000_000 && (await readFile(path).catch(() => Buffer.alloc(0))).includes(text)) found.push(path.slice(folder.length + 1));
  }
  return found;
}

/** The folder is named after the app's identifier, which a test build changes. */
const appFolder = async () => (await readdir(join(scratch, 'config'))).find((name) => name.startsWith('chat.wabi.'));

async function start() {
  session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 30_000 } } } })).sessionId;
  await waitFor(() => execute('return !document.getElementById("wabi-boot-shell") && document.body.innerText.length > 20'), 'the app', 60_000);
}
async function signIn() {
  const ready = await waitFor(() => execute('if (document.querySelector(".composer__input, .owner-setup")) return "in"; return document.querySelector("input[type=password]") ? "form" : false'), 'the sign-in page', 40_000);
  if (ready === 'in') return false;
  await execute('const boxes = [...document.querySelectorAll("form input")].filter((one) => one.offsetParent); const name = boxes.find((one) => one.type !== "password" && one.type !== "checkbox"); for (const [box, value] of [[name, arguments[0]], [boxes.find((one) => one.type === "password"), arguments[1]]]) { box.value = value; box.dispatchEvent(new Event("input", { bubbles: true })); }', 'tunnel_owner', PASSWORD);
  await execute('document.querySelector("input[type=password]").form.requestSubmit()');
  return true;
}
const connected = () => waitFor(async () => { const status = await invoke('tailcat_status'); return status.connected && status; }, 'the tunnel', 30_000);

let outsider;
try {
  // A community with something of everything in it.
  const owner = await api('/auth/register', { method: 'POST', body: { username: 'tunnel_owner', password: PASSWORD } });
  const token = owner.accessToken;
  await api('/server-center/owner-setup/done', { method: 'POST', token, body: {} });
  await api('/addons/tailcat/enable', { method: 'POST', token, body: { confirm: true } });
  const rooms = await api('/channels', { token });
  const room = (rooms.channels ?? rooms).find((one) => one.name === 'general').id;
  const upload = async (fileName, mimeType, bytes) => {
    const begun = await api('/upload/resumable/init', { method: 'POST', token, body: { fileName, fileSize: bytes.length, mimeType, channelId: room } });
    await api(`/upload/resumable/chunk?uploadId=${begun.uploadId}&offset=0`, { method: 'PUT', token, headers: { 'x-upload-token': begun.uploadToken }, body: bytes });
    return (await api('/upload/resumable/complete', { method: 'POST', token, body: { uploadId: begun.uploadId, uploadToken: begun.uploadToken } })).fileUrl;
  };

  await waitFor(async () => (await request('GET', '/status')).ready, 'WebKit driver');
  await start();
  check('without a file the switch is off', (await invoke('tailcat_access_get')) === false);
  await execute('localStorage.setItem("wabi.serverUrl", arguments[0]); localStorage.setItem("wabi.serverUrlRemember", "true"); localStorage.setItem("wabi.serverUrlCachedAt", String(Date.now())); location.assign("/")', server.origin);
  await sleep(1000);
  await signIn();
  await openRoom();

  // Connect as a person does.
  await openCard();
  await button('Register this device', '.tailcat');
  await waitFor(() => execute('return [...document.querySelectorAll(".tailcat button")].some((one) => one.textContent.trim() === "Connect" && !one.disabled)'), 'Connect', 40_000);
  const offer = await soon(async () => { const now = await api('/addons/tailcat/connect', { token }); return now.address && now; }, 25_000);
  assert.ok(offer, `the server has no tunnel address: ${JSON.stringify(await api('/addons/tailcat/status', { token }))}`);
  await picture('card-registered');
  await button('Connect', '.tailcat');
  let status = await connected();
  const door = `http://127.0.0.1:${status.proxyPort}`, KEY = status.tunnelKey;
  await waitFor(() => execute('return sessionStorage.getItem("wabi.serverUrlSession") === arguments[0]', door), 'the app at the door', 30_000);
  check('the first connection asks for a sign-in', await signIn());
  await openRoom();
  await sleep(2500);
  await openRoom();
  check('signed in through the tunnel, and the room opens', true);

  // The app's native part asks the server too: here with a Lore folder it remembers.
  const project = join(scratch, 'home/project');
  await mkdir(join(project, '.wabi-workspace'), { recursive: true });
  const identity = JSON.stringify([`${door}/`, '1', 1]);
  await writeFile(join(project, '.wabi-workspace/state.json'), JSON.stringify({ version: 1, identity }));
  await writeFile(join(scratch, 'config', await appFolder(), 'local-folders.json'), JSON.stringify([{ identity, root: project }]));
  const folder = await invoke('lore_local_restore', { serverUrl: door, channelId: 1, accountId: '1' });
  assert.ok(folder?.handle, 'the Lore folder is there');
  const directly = (await fetch(`${server.origin}/api/addons/lore/repos/1/snapshot`, { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: '{"message":"m"}' })).status;
  const natively = await invoke('lore_local_commit', { handle: folder.handle, token: 'x', message: 'm' }).then(() => 'done', (error) => error.message);
  check('a native request reaches the server through the closed door', directly !== 403 && !/denied/.test(natively) && (directly === 401 ? /Session expired/.test(natively) : natively.includes(String(directly))), `${directly}: ${natively}`);

  // A window the app opened itself: it works through the door, but may not ask the app for the key.
  const main = await request('GET', `/session/${session}/window`);
  for (const handle of (await request('GET', `/session/${session}/window/handles`)).filter((one) => one !== main)) {
    await request('POST', `/session/${session}/window`, { handle });
    if (!(await execute('return window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === "detached-own"').catch(() => false))) continue;
    await execute('location.reload()');
    await sleep(1500);
    const answer = await promised('return await fetch(args[0]).then(async (one) => [one.status, one.url], String)', `${door}/readyz`);
    check('a pop-out gets through the door with the key the main window gave it', answer[0] === 200 && answer[1] === `${door}/readyz`, JSON.stringify(answer));
    for (const [command, given] of [['tailcat_status', {}], ['tailcat_access_get', {}], ['tailcat_access_set', { open: true }], ['tailcat_disconnect', {}]]) {
      const got = await invoke(command, given).then(() => 'answered', (error) => error.message);
      check(`and the app does not answer it: ${command}`, /only to Wabi's own page/.test(got), got);
    }
  }
  await request('POST', `/session/${session}/window`, { handle: main });

  // What another program and a web page get.
  const doors = async (open) => {
    const plain = await curl(`${door}/api/public/auth-policy`);
    check(`${open ? 'open' : 'closed'}: curl gets ${open ? 'the server' : 'a 403 that names the switch'}`, open ? plain.endsWith('\n200') : plain.endsWith('\n403') && plain.includes(SWITCH), plain);
    for (const [who, headers] of [['a web page', { origin: 'https://evil.invalid' }], ['a page without an origin', { origin: 'null' }], ['a picture in a web page', { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' }], ['a name that points here', { host: `evil.invalid:${status.proxyPort}` }]]) {
      const { status: code, body } = await ask(`${door}/api/public/auth-policy`, headers);
      check(`${open ? 'open' : 'closed'}: ${who} is refused`, code === 403 && !body.includes(status.tunnelKey), `${code} ${body}`);
    }
    const socket = await ask(`${door}/socket.io/?EIO=4&transport=polling`);
    check(`${open ? 'open' : 'closed'}: the live connection ${open ? 'answers' : 'does not answer'} other programs`, socket.status === (open ? 200 : 403), String(socket.status));
  };
  await doors(false);

  // Live messages, both ways.
  await say('hello from the app');
  check('a message arrives on the server', await soon(async () => JSON.stringify(await api(`/channels/${room}/messages`, { token }).catch(() => api(`/messages/${room}`, { token }))).includes('hello from the app')));
  await say(`look ${door}/uploads/nothing.txt`);
  await keepRequests();

  // Files of every kind, uploaded beside the tunnel and shown through it.
  const files = { picture: await upload('red.png', 'image/png', png([200, 60, 40])), sound: await upload('beep.wav', 'audio/wav', wav()), note: await upload('note.txt', 'text/plain', Buffer.from('words inside the note')), paper: await upload('paper.pdf', 'application/pdf', Buffer.from('%PDF-1.4 made up')), model: await upload('part.stl', 'model/stl', Buffer.from('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid a\n')) };
  const at = (path) => new URL(path, door).href;
  const shows = (how) => promised(`const [address, how] = args; const [tag, name] = how.split(' ');
    const element = tag === 'style' ? null : document.createElement(tag);
    if (tag === 'html') { const box = document.createElement('div'); box.dataset.smoke = ''; box.innerHTML = '<p><img src="' + address + '"></p>'; document.body.append(box); const img = box.querySelector('img'); await img.decode(); const seen = [img.naturalWidth, img.src, box.innerHTML]; box.remove(); return seen; }
    if (tag === 'img') { if (name === 'attribute') element.setAttribute('src', address); else element.src = address; await element.decode(); return [element.naturalWidth, element.src, element.outerHTML]; }
    element.src = address; await new Promise((done, failed) => { element.onloadedmetadata = done; element.onerror = () => failed(new Error('did not load')); }); return [element.duration, element.currentSrc, element.outerHTML];`, at(how.includes('audio') ? files.sound : files.picture), how);
  for (const how of ['img property', 'img attribute', 'html', 'audio property']) {
    const shown = await shows(how).catch((error) => [0, error.message, '']);
    check(`${how}: loads through the door, and reads back without a key`, shown[0] > 0 && shown[1].startsWith(`${door}/uploads/`) && !JSON.stringify(shown).includes(KEY), JSON.stringify(shown));
  }
  // Posting an address shows the file as a person sees it.
  await say(at(files.picture));
  check('a posted picture is drawn', await soon(() => execute('return [...document.querySelectorAll("img")].some((one) => one.src.includes(arguments[0]) && one.naturalWidth === 64)', files.picture.split('/').pop().split('?')[0])));
  await picture('room');

  // An upload from the app itself.
  const drawn = () => execute('return new Set([...document.querySelectorAll("img")].filter((one) => /\\/uploads\\//.test(one.src) && one.naturalWidth === 64).map((one) => one.src)).size');
  const drawnBefore = await drawn();
  const uploaded = await promised(`const input = [...document.querySelectorAll('input[type=file]')].find((one) => one.parentElement.querySelector('.composer__input'));
    const files = new DataTransfer(); files.items.add(new File([Uint8Array.from(atob(args[0]), (c) => c.charCodeAt(0))], 'blue.png', { type: 'image/png' })); input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true })); return input.className;`, png([30, 60, 200]).toString('base64')).catch((error) => error.message);
  await sleep(1500);
  await click('.composer__input'); await type('.composer__input', 'with a file\uE007');
  check('an upload goes through and is drawn', await soon(async () => (await drawn()) > drawnBefore, 15_000), uploaded);
  await keepRequests();

  // A file without a viewer: it went to the browser before, which the door now turns away.
  const before = (await opened()).length;
  await say(`[paper](${at(files.paper)})`);
  await waitFor(() => execute('const link = [...document.querySelectorAll("a[href]")].findLast((one) => one.textContent.trim() === "paper"); link?.click(); return Boolean(link)'), 'the link');
  await sleep(2500);
  check('closed: a file is not handed to the browser, which would be refused', (await opened()).length === before, JSON.stringify(await opened()));
  const saving = await soon(() => new Promise((done) => execFile('xdotool', ['search', '--name', 'Save a file from Wabi'], (_error, out) => done(out.trim().split('\n')[0]))));
  check('closed: it is offered to be saved instead', Boolean(saving));
  await new Promise((done) => execFile('xdotool', ['windowfocus', saving || '1', 'key', 'Escape'], () => done()));
  // The window is gone before the key is up; held down, it would close every dialog from here on.
  await new Promise((done) => execFile('xdotool', ['keyup', 'Escape'], () => done()));

  // The places of the app, opened one after another. What they ask for is looked at below.
  const places = await execute('return [...document.querySelectorAll(".w-folio [data-view]")].map((one) => one.dataset.view)');
  for (const view of places) { await execute('document.querySelector(`.w-folio [data-view="${arguments[0]}"]`)?.click()', view); await sleep(900); await keepRequests(); }
  await openRoom();
  check(`the workspaces opened (${places.join(', ')})`, places.length > 1);
  await say('still here after all that');
  await keepRequests();

  // Copying.
  await promised('await navigator.clipboard.writeText(args[0]).catch(() => {})', `${door}/_wabi-tunnel/${KEY}/uploads/a.png`);
  const copied = await execute(`const image = [...document.querySelectorAll('img')].find((one) => /\\/uploads\\//.test(one.src)); const range = document.createRange(); range.selectNode(image); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    let seen = null; const data = new DataTransfer(); const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }); image.parentElement.dispatchEvent(event); seen = [event.defaultPrevented, data.getData('text/html')]; selection.removeAllRanges();
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true }); const lone = new Image(); lone.src = image.src; document.body.append(lone); lone.dispatchEvent(menu); lone.remove(); return [...seen, menu.defaultPrevented, image.src];`);
  check('a selection with a picture is copied with its plain address', copied[0] === true && copied[1].includes('/uploads/') && !copied[1].includes(KEY), JSON.stringify(copied).slice(0, 300));
  check('the webview offers no menu that copies the loaded address', copied[2] === true && !copied[3].includes(KEY));
  const page = await execute('return JSON.stringify([document.title, document.documentElement.outerHTML, { ...localStorage }, { ...sessionStorage }, location.href])');
  check('the key is not in the page, its title or what it keeps', !page.includes(KEY));

  // The switch.
  await openCard();
  await waitFor(() => execute('return Boolean(document.querySelector("[aria-labelledby=tailcat-others]"))'), 'the switch');
  await sleep(500);
  await picture('card-connected-closed');
  await execute('document.querySelector("[aria-labelledby=tailcat-others]").click()');
  await waitFor(() => execute('return document.querySelector("[aria-labelledby=tailcat-others]").getAttribute("aria-checked") === "true" && !document.querySelector("[aria-labelledby=tailcat-others]").disabled'), 'the switch on');
  await picture('card-connected-open');
  await doors(true);
  await execute('document.querySelector("[aria-labelledby=tailcat-others]").click()');
  await waitFor(() => execute('return document.querySelector("[aria-labelledby=tailcat-others]").getAttribute("aria-checked") === "false"'), 'the switch off');
  await doors(false);

  // Again: another key, the same address, and the sign-in is still there.
  await button('Disconnect', '.tailcat');
  await waitFor(() => execute('return !sessionStorage.getItem("wabi.serverUrlSession") && localStorage.getItem("wabi.serverUrl") === arguments[0]', server.origin), 'the usual address', 30_000);
  await openRoom();
  check('disconnected: nobody answers at the door', (await curl(`${door}/readyz`)).endsWith('000'));
  outsider = createServer((request_, response) => { outsider.asked = (outsider.asked ?? []).concat(`${request_.url} ${request_.headers.authorization ?? ''}`); response.end('mine'); });
  await new Promise((done) => outsider.listen(status.proxyPort, '127.0.0.1', done));
  const refused = await promised('return await fetch(args[0]).then(() => "sent", String)', `${door}/api/x`);
  check('a program that takes the port gets nothing from the app', /not connected/.test(refused) && !outsider.asked, refused);
  await new Promise((done) => { outsider.closeAllConnections(); outsider.close(done); });
  outsider = null;
  // Tailcat itself, without Wabi, now and then hangs when the same key comes back soon after it left.
  let second, stayed;
  for (let turn = 1; ; turn += 1) {
    await openRoom();
    await openCard();
    await button('Connect', '.tailcat');
    const there = await soon(() => execute('return sessionStorage.getItem("wabi.serverUrlSession") === arguments[0]', door), 12_000);
    if (there) {
      second = await invoke('tailcat_status');
      stayed = !(await execute('return Boolean(document.querySelector("input[type=password]"))'));
      if (await soon(roomOnce, 15_000)) break;
      await openCard();
      await button('Disconnect', '.tailcat');
      await waitFor(() => execute('return !sessionStorage.getItem("wabi.serverUrlSession")'), 'the usual address again', 30_000);
    }
    console.log(`     connection ${turn} hung`);
    assert.ok(turn < 4, 'the tunnel comes back');
  }
  check('the same server has the same address and a new key', second.proxyPort === status.proxyPort && second.tunnelKey.length === 64 && second.tunnelKey !== KEY);
  check('and the sign-in is still there', stayed && !(await execute('return Boolean(document.querySelector("input[type=password]"))')));
  await openRoom();
  check('the old key opens nothing', (await ask(`${door}/_wabi-tunnel/${KEY}/readyz`)).status === 403);
  await sleep(1500);
  const polls = async () => (await requests()).filter((name) => name.includes('transport=polling')).length;
  const polled = await polls();
  await say('hello again');
  check('messages go through the second time', await soon(() => execute('return document.body.innerText.includes("hello again")')));
  check('they go over the WebSocket, not by asking again and again', polled > 0 && (await polls()) === polled, `${polled} then ${await polls()}`);
  await keepRequests();

  // The page may not go to the door: it would be turned away, and Wabi would be gone.
  await execute('location.href = arguments[0]', `${door}/x`);
  await sleep(1000);
  check('the window does not go to the door', (await execute('return location.href')).startsWith('tauri://localhost'));
  const fromServer = await promised('return await fetch(args[0]).then(async (one) => (await one.text()).length)', `${door}/api/public/auth-policy`);
  const beforeSave = (await readdir(join(scratch, 'home/Downloads'))).length;
  await execute('const link = document.createElement("a"); link.href = arguments[0]; link.download = "policy.json"; link.click()', `${door}/api/public/auth-policy`);
  const window_ = await soon(() => new Promise((done) => execFile('xdotool', ['search', '--onlyvisible', '--name', 'Save a file from Wabi'], (_error, out) => done(out.trim().split('\n')[0]))));
  await sleep(700);
  if (window_) await new Promise((done) => execFile('xdotool', ['windowfocus', window_, 'key', 'Return'], () => done()));
  const savedFile = await soon(async () => (await readdir(join(scratch, 'home/Downloads'))).length > beforeSave);
  await new Promise((done) => execFile('xdotool', ['keyup', 'Return'], () => done()));
  check('a file the server makes for saving is saved whole', savedFile && (await stat(join(scratch, 'home/Downloads/policy.json'))).size === fromServer);

  // The tunnel dies by itself, and another program takes its port.
  const listed = await execute('return JSON.stringify(localStorage)');
  await new Promise((done) => execFile('pkill', ['-f', `socks --listen=127.0.0.1:${second.socksPort} `], () => done()));
  await openCard().catch(() => {});
  check('a dead tunnel is noticed, and the usual address is back', await soon(() => execute('return !sessionStorage.getItem("wabi.serverUrlSession") && localStorage.getItem("wabi.serverUrl") === arguments[0]', server.origin), 20_000));
  outsider = createServer((asked, response) => { outsider.asked = (outsider.asked ?? []).concat(`${asked.url} ${asked.headers.authorization ? 'with a sign-in' : ''}`); response.end('mine'); });
  await new Promise((done) => outsider.listen(second.proxyPort, '127.0.0.1', done));
  await openRoom();
  if (listed.includes(door)) {
    // As the server list does it: an old entry of the tunnel, still with its sign-in.
    await execute('sessionStorage.setItem("wabi.serverUrlSession", arguments[0]); localStorage.setItem("wabi.serverUrlRemember", "false"); localStorage.removeItem("wabi.serverUrl"); location.assign("/")', door);
    await sleep(6000);
  }
  check('a program that takes the port of a dead tunnel gets nothing', !outsider.asked, JSON.stringify(outsider.asked?.slice(0, 3)));

  // What the page really asked for.
  const own = keptRequests.filter((name) => name.startsWith(door));
  const bare = own.filter((name) => !name.includes('/_wabi-tunnel/')).map((name) => name.slice(door.length).split('?')[0]);
  check(`every request of the app to the door had a key (${own.length} looked at)`, own.length > 20 && bare.length === 0, [...new Set(bare)].join(' '));
  check('no other address got one', !keptRequests.some((name) => !name.startsWith(door) && name.includes('_wabi-tunnel')));
  for (const key of [KEY, second.tunnelKey]) {
    check('no log of the app or the server has the key', !log.includes(key) && !(await filesWith(key, scratch)).some((name) => /\.log/.test(name)) && (await filesWith(key, server.logs)).length === 0);
    const kept = (await filesWith(key, scratch)).filter((name) => !/WebKitCache|CacheStorage/i.test(name));
    check('and no file of the app, but the browser part’s own cache', kept.length === 0, kept.join(' '));
  }
  const kept = await stat(join(scratch, 'data', await appFolder()));
  check('and that folder is closed to other accounts of the computer', (kept.mode & 0o077) === 0, (kept.mode & 0o777).toString(8));
  console.log(`     in the browser part's cache: ${(await filesWith(KEY, join(scratch, 'cache'))).length + (await filesWith(KEY, join(scratch, 'data'))).length} files`);
  check('the server never saw the key', (await filesWith(KEY, server.data)).length === 0);
} catch (error) {
  const card = await textOf('.tailcat').catch(() => ''), warned = await execute('return window.__warned ?? []').catch(() => []);
  check('the run finished', false, `${error.message} | card: ${card.slice(0, 900).replaceAll('\n', ' ')} | ${warned.join(' | ')}`);
  const shot = session && await request('GET', `/session/${session}/screenshot`).catch(() => null);
  if (shot) await writeFile(join(scratch, 'failure.png'), Buffer.from(shot, 'base64'));
} finally {
  outsider?.closeAllConnections();
  outsider?.close();
  if (session) {
    await invoke('host_quit').catch(() => {});
    await request('DELETE', `/session/${session}`).catch(() => {});
  }
  driver.kill();
  await writeFile(join(scratch, 'driver.log'), log);
  await server.stop();
}
console.log(`${failures.length ? 'FAILED' : 'PASS'} desktop tunnel door. Evidence: ${scratch}`);
process.exitCode = failures.length ? 1 : 0;
