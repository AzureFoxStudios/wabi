#!/usr/bin/env node
// Real Linux window: nothing in the desktop app does nothing when it is clicked.
// Files of the community, mail and phone links, players and maps, drawings, the
// panel layout after a restart, and "open in a window".
//
// Build and run as desktop-own-pages-smoke.mjs says, with the same configuration:
//   xvfb-run -a -s '-screen 0 2400x1200x24' dbus-run-session -- \
//     node scripts/desktop-dead-ends-smoke.mjs src-tauri/target/debug/wabi-desktop
// WABI_SMOKE_SCREENSHOTS names a folder for pictures of what a person sees.
//
// No real site is reached: "the browser" and "the mail program" are a stand-in
// `xdg-open` that writes down its argument, and the webview's proxy is a closed
// port. What a player would load is judged by the content rules, which refuse it
// before the network is asked.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';

assert.ok(process.argv[2], 'Usage: node scripts/desktop-dead-ends-smoke.mjs /path/to/wabi-desktop');
const binary = resolve(process.argv[2]);
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Disposable-Dead-Ends-2026!';
const scratch = await mkdtemp(join(tmpdir(), 'wabi-dead-ends-'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const failures = [];
function check(name, passed, detail = '') {
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || !detail ? '' : `: ${detail}`}`);
  if (!passed) failures.push(name);
}

const openedFile = join(scratch, 'opened.txt');
await writeFile(openedFile, '');
for (const name of ['bin', 'data', 'config', 'cache', 'home', 'home/Downloads']) await mkdir(join(scratch, name));
await writeFile(join(scratch, 'bin/xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openedFile}'\n`, { mode: 0o755 });
await writeFile(join(scratch, 'config/user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
const opened = async () => (await readFile(openedFile, 'utf8')).split('\n').filter(Boolean);
async function newlyOpened(action, wait = 2500) {
  const before = (await opened()).length;
  await action();
  for (const end = Date.now() + wait; Date.now() < end && (await opened()).length === before;) await sleep(100);
  await sleep(300); // a second opening of the same link would be a fault too
  return (await opened()).slice(before);
}

const port = 47330;
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
  env: {
    ...process.env, PATH: `${join(scratch, 'bin')}:${process.env.PATH}`, HOME: join(scratch, 'home'), LANG: 'C.UTF-8',
    XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
    GDK_BACKEND: 'x11', TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1'
  },
  // A save window opens in the folder the app was started in.
  cwd: join(scratch, 'home/Downloads'), stdio: ['ignore', 'pipe', 'pipe']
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
    const answer = await Promise.resolve().then(ready).catch(() => false);
    if (answer) return answer;
  }
  throw new Error(`Timed out: ${what}`);
}
const soon = (ready, timeout = 5000) => waitFor(ready, '', timeout).catch(() => false);
const seen = (selector) => execute('const found = document.querySelector(arguments[0]); return Boolean(found && found.getBoundingClientRect().height > 0)', selector);
const textOf = (selector) => execute('return document.querySelector(arguments[0])?.innerText ?? ""', selector);
const here = () => request('GET', `/session/${session}/url`);
async function click(selector) {
  await execute('document.querySelector(arguments[0])?.scrollIntoView({ block: "nearest" })', selector);
  const element = await request('POST', `/session/${session}/element`, { using: 'css selector', value: selector });
  await request('POST', `/session/${session}/element/${Object.values(element)[0]}/click`, {});
}
const button = (text) => waitFor(() => execute('const found = [...document.querySelectorAll("button")].find((one) => one.textContent.trim() === arguments[0] && !one.disabled); found?.click(); return Boolean(found)', text), `button ${text}`);
async function picture(name) {
  if (!pictures) return;
  await mkdir(pictures, { recursive: true });
  await writeFile(join(pictures, `${name}.png`), Buffer.from(await request('GET', `/session/${session}/screenshot`), 'base64'));
}
async function start() {
  session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 30_000 } } } })).sessionId;
  await watch();
}
/** Write down what the page complains about and what its content rules refuse. */
const watch = () => soon(() => execute(`
  if (!window.__watched) {
    window.__watched = { refused: [], console: [] };
    addEventListener('securitypolicyviolation', (event) => __watched.refused.push(event.effectiveDirective + ' ' + event.blockedURI));
    for (const level of ['warn', 'error']) { const before = console[level]; console[level] = (...args) => { __watched.console.push(args.map(String).join(' ')); before.apply(console, args); }; }
  }
  return true`), 30_000);
const refusedSince = async (from, pattern) => (await execute('return __watched.refused')).slice(from).filter((line) => pattern.test(line));
const refusals = () => execute('return __watched.refused.length');
const windows = (name) => { try { return execFileSync('xdotool', ['search', '--onlyvisible', '--name', name], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch { return []; } };

let token, origin, room;
async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const raw = body instanceof Uint8Array;
  const response = await fetch(`${origin}/api${path}`, {
    method, headers: { ...(raw || body === undefined ? {} : { 'content-type': 'application/json' }), authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body)
  });
  const answer = await response.json().catch(() => null);
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(answer)}`);
  return answer;
}
async function upload(fileName, mimeType, bytes) {
  const begun = await api('/upload/resumable/init', { method: 'POST', body: { fileName, fileSize: bytes.length, mimeType, channelId: room } });
  await api(`/upload/resumable/chunk?uploadId=${begun.uploadId}&offset=0`, { method: 'PUT', headers: { 'x-upload-token': begun.uploadToken }, body: bytes });
  const { fileUrl } = await api('/upload/resumable/complete', { method: 'POST', body: { uploadId: begun.uploadId, uploadToken: begun.uploadToken } });
  return new URL(fileUrl, origin).href;
}
async function say(text) {
  await click('.composer__input');
  const box = await request('POST', `/session/${session}/element`, { using: 'css selector', value: '.composer__input' });
  await request('POST', `/session/${session}/element/${Object.values(box)[0]}/value`, { text: `${text}\uE007` });
}
/** Post a link and give the selector of it in the message. */
async function link(name, address) {
  await say(`[${name}](${address})`);
  await waitFor(() => execute('const found = [...document.querySelectorAll("a[href]")].find((one) => one.textContent.trim() === arguments[0]); found?.setAttribute("data-smoke", arguments[0]); return Boolean(found)', name), `the link ${name}`);
  return `a[data-smoke="${name}"]`;
}
function png() {
  const part = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(64, 0); head.writeUInt32BE(64, 4); head.set([8, 2], 8);
  const rows = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from([200, 60, 40]))])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
/** Files that reached this computer, wherever a save put them. */
const saved = async () => (await readdir(join(scratch, 'home'), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && !/\/\./.test(entry.parentPath)).map((entry) => entry.name);
/** Say yes in the system's own save window, if one opens. */
async function acceptSave() {
  const dialog = await soon(() => windows('Save a file from Wabi').at(-1), 6000);
  if (!dialog) return false;
  // A window that is not drawn yet takes no focus.
  await waitFor(() => { execFileSync('xdotool', ['windowfocus', dialog], { stdio: 'ignore' }); return true; }, 'the save window drawn', 5000);
  await sleep(500);
  execFileSync('xdotool', ['key', 'Return']);
  return soon(() => !windows('Save a file from Wabi').length);
}
/** A note stands over the newest message for some seconds. */
const noToast = async () => {
  // It waits for a pointer that rests on it.
  await click('.composer__input');
  return soon(() => execute('return !document.querySelector(".w-toast")'), 9000);
};
const closeGlance = () => execute('document.querySelector(".glance-dialog header button")?.click()');

const sections = {
  async system() {
    for (const [name, address, wanted] of [
      ['mail to us', 'mailto:someone@mail.invalid?subject=Hello%20there', 'mailto:someone@mail.invalid?subject=Hello%20there'],
      ['call us', 'tel:+15550100', 'tel:+15550100']
    ]) {
      const at = await link(name, address);
      const got = await newlyOpened(() => click(at));
      check(`"${name}" opens the system's own program, once`, got.join() === wanted, JSON.stringify(got));
      check('and Wabi stays', (await here()).startsWith('tauri://localhost') && await seen('.composer__input'), await here());
    }
    const attach = await link('mail with a file', 'mailto:someone@mail.invalid?attach=/etc/hostname&subject=x');
    const got = await newlyOpened(() => click(attach));
    check('a mail link cannot attach a file of this computer', !got.join().includes('attach'), JSON.stringify(got));
    const chat = await link('chat with us', 'https://page.invalid/chat');
    await execute('const at = document.querySelector(arguments[0]); at.removeAttribute("target"); at.href = "xmpp:someone@chat.invalid"', chat);
    check('another kind of link opens nothing', (await newlyOpened(() => click(chat))).length === 0);
    check('and Wabi stays', (await here()).startsWith('tauri://localhost') && await seen('.composer__input'), await here());
    await noToast();
    for (const address of ['file:///etc/hostname', 'steam://run/1', 'javascript:alert(1)', 'data:text/html,x', 'smb://host.invalid/x', '/etc/hostname', 'mailto:', 'tel:../../x']) {
      const answer = await invoke('open_external_url', { url: address });
      check(`nothing else is opened: ${address}`, 'refused' in answer, JSON.stringify(answer));
    }
  },
  async files() {
    const files = {
      picture: await upload('red.png', 'image/png', png()),
      note: await upload('note.txt', 'text/plain', Buffer.from('words inside the note')),
      paper: await upload('paper.pdf', 'application/pdf', Buffer.from('%PDF-1.4 made up')),
      model: await upload('part.stl', 'model/stl', Buffer.from('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid a\n'))
    };
    for (const guarded of [false, true]) {
      const how = guarded ? 'signed' : 'plain';
      if (guarded) {
        await api('/admin/policies/upload_links', { method: 'POST', body: { plainLinksWork: false } });
        await sleep(1500);
        const refused = await fetch(files.picture);
        check('the server now wants a signed link', refused.status === 401 || refused.status === 403, String(refused.status));
      }
      const before = (await opened()).length;
      await click(await link(`${how} picture`, files.picture));
      check(`${how}: a picture opens in Wabi's viewer`, await soon(() => execute('const shown = document.querySelector(".glance-media img"); return Boolean(shown?.naturalWidth === 64)')));
      await picture(`file-picture-${how}`);
      await closeGlance();
      await click(await link(`${how} note`, files.note));
      check(`${how}: a text file opens in the Reader`, await soon(() => execute('return [...document.querySelectorAll("*")].some((one) => !one.children.length && one.textContent.includes("words inside the note"))')));
      await picture(`file-note-${how}`);
      await openRoom();
      await click(await link(`${how} model`, files.model));
      check(`${how}: a model opens in the model workspace`, await soon(() => execute('return Boolean(document.querySelector(".models .model-card--native"))')));
      await picture(`file-model-${how}`);
      await openRoom();
      const count = (await saved()).length;
      const paper = await link(`${how} paper`, files.paper);
      const got = await newlyOpened(async () => { await click(paper); if (guarded) await acceptSave(); });
      if (guarded) {
        check('signed: another file is saved', await soon(async () => (await saved()).length > count, 6000), JSON.stringify(await saved()));
        check('and the person is told', await soon(() => execute('return document.body.innerText.includes("The file is saved.")')));
        await picture('file-saved');
        await noToast();
      } else check('plain: another file opens in the browser', got.length === 1 && got[0].startsWith(files.paper), JSON.stringify(got));
      if (guarded) check('no signed link left the app', !(await opened()).slice(before).some((one) => /[?&]l[ks]=/.test(one)), JSON.stringify((await opened()).slice(before)));
    }
    // The app takes the key off an address before it sends it; another program may not.
    const strange = await link('signed elsewhere', 'https://other.invalid/uploads/a.pdf');
    await execute('document.querySelector(arguments[0]).href += "?lk=1&le=99999999999&lu=2&lsi=a-b&li=3&ls=abcdef"', strange);
    const got = await newlyOpened(() => click(strange));
    check('a signed link of another community is not handed over', got.length === 0, JSON.stringify(got));
    check('and the person is told', await soon(() => execute('return document.body.innerText.includes("That file couldn’t be opened")')));
    await noToast();
    const logs = await everyLog();
    check('no signed link is in a log', !/[?&]ls=[0-9a-f]/i.test(logs), logs.match(/.{40}[?&]ls=.{10}/)?.[0]);
  },
  async saveButtons() {
    // As most save buttons do it: a link that is never in the page, dropped at once.
    const count = (await saved()).length;
    await execute('const url = URL.createObjectURL(new Blob(["words to keep"])); const link = document.createElement("a"); link.href = url; link.download = "kept words.txt"; link.click(); URL.revokeObjectURL(url)');
    await acceptSave();
    check('a save button opens the save window and the file is there', await soon(async () => (await saved()).length > count && (await saved()).some((name) => /kept.words\.txt/.test(name)), 6000), JSON.stringify(await saved()));
    check('and the person is told', await soon(() => execute('return document.body.innerText.includes("The file is saved.")')));
    await noToast();
    const stray = await execute('const data = new DataTransfer(); data.items.add(new File(["x"], "x.txt")); const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }); document.querySelector(".composer__input").ownerDocument.documentElement.dispatchEvent(drop); return drop.defaultPrevented');
    check('a file dropped beside everything does not replace the app', stray === true);
  },
  async players() {
    await execute(`const before = window.fetch; window.fetch = (address, ...rest) => /url-preview.*youtube/.test(String(address))
      ? Promise.resolve(new Response(JSON.stringify({ youtubeId: 'AAAAAAAAAAA', title: 'A made-up video', channelName: 'A channel' }), { headers: { 'content-type': 'application/json' } })) : before(address, ...rest)`);
    let from = await refusals();
    await say('https://www.youtube.com/watch?v=AAAAAAAAAAA');
    await waitFor(() => seen('.lc-video'), 'the video card');
    if (await seen('.lc-poster')) await click('.lc-poster');
    await sleep(1500);
    await picture('youtube');
    check('YouTube: no empty box', !(await seen('.lc-embed iframe')), (await refusedSince(from, /youtube/)).join(' | '));
    check('YouTube: a button opens the browser', (await newlyOpened(() => outside('.lc-video'))).join() === 'https://www.youtube.com/watch?v=AAAAAAAAAAA');

    from = await refusals();
    const site = await link('a page', 'https://page.invalid/x');
    await execute('document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, altKey: true, button: 0 }))', site);
    await waitFor(() => seen('.glance-dialog'), 'Glance');
    await sleep(1000);
    await picture('glance');
    check('Glance: no empty box', !(await seen('.glance-dialog iframe')), (await refusedSince(from, /page\.invalid/)).join(' | '));
    check('Glance: a button opens the browser', (await newlyOpened(() => outside('.glance-dialog'))).join() === 'https://page.invalid/x');
    await closeGlance();
  },
  async drawings() {
    // A real drawing, from the tests of the reader that is part of the app.
    const step = await upload('bracket.step', 'model/step', await readFile(new URL('../frontend/node_modules/@sunbox/occt-import-js/test/testfiles/rounded-cube/rounded-cube.step', import.meta.url)));
    const from = await refusals();
    await say(step);
    await waitFor(() => seen('.model-launcher .preview-state button'), 'the drawing');
    await click('.model-launcher .preview-state button');
    for (const end = Date.now() + 30_000; Date.now() < end && !(await seen('.model-launcher canvas')) && !(await seen('.model-launcher .w-notice'));) await sleep(250);
    await sleep(2000);
    await picture('step');
    check('STEP: the drawing opens in the app', (await seen('.model-launcher canvas')) && !(await seen('.model-launcher .w-notice')), `${(await textOf('.model-launcher')).replaceAll('\n', ' ')} ${(await refusedSince(from, /./)).join(' | ')}`);
  },
  async plan() {
    const lines = ['0', 'SECTION', '2', 'ENTITIES', '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '100', '21', '80', '0', 'LINE', '8', '0', '10', '100', '20', '0', '11', '0', '21', '80', '0', 'ENDSEC', '0', 'EOF', ''];
    const from = await refusals();
    await say(await upload('plan.dxf', 'application/dxf', Buffer.from(lines.join('\n'))));
    await waitFor(() => seen('.model-launcher .preview-state button'), 'the plan');
    await click('.model-launcher .preview-state button');
    const drawn = await soon(async () => /2 entities/.test(await textOf('.model-launcher:has(.cad-document)')), 6000);
    await sleep(500);
    await picture('plan');
    check('DXF: the plan is drawn', drawn && !(await refusedSince(from, /blob/)).length, (await refusedSince(from, /./)).join(' | '));
  },
  async steam() {
    await say('steam://run/1');
    await sleep(1000);
    const join = await seen('.steam-join-button');
    if (join) { await click('.steam-join-button'); await waitFor(() => execute('const found = [...document.querySelectorAll("[role=dialog] button, [role=alertdialog] button")].find((one) => /^Launch/.test(one.textContent.trim())); found?.click(); return Boolean(found)'), 'the question'); await sleep(1500); }
    check('no button takes the app away for Steam', !join && (await here()).startsWith('tauri://localhost'), await here());
  },
  async map() {
    const from = await refusals();
    const before = await execute('return document.querySelectorAll("iframe").length');
    if (await seen('.w-folio [data-view="map"]')) await click('.w-folio [data-view="map"]');
    else {
      await click('.w-folio__more-wrap button');
      await waitFor(() => execute('const found = [...document.querySelectorAll("[role=menuitemradio]")].find((one) => /^Map/.test(one.textContent.trim())); found?.click(); return Boolean(found)'), 'Map in the menu');
    }
    check('the map opens', await soon(() => execute('return document.querySelector(".stage-bar")?.dataset.view === "map"')));
    await sleep(3000);
    await picture('map');
    check('the map is drawn by Wabi, without a frame', (await execute('return document.querySelectorAll("iframe").length')) === before && !(await refusedSince(from, /openstreetmap|frame/)).length, (await refusedSince(from, /./)).join(' | '));
    await openRoom();
  },
  async popOut() {
    await execute('const room = [...document.querySelectorAll("button")].find((one) => /general/.test(one.textContent) && one.offsetParent); room.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 300 }))');
    const item = await soon(() => execute('const found = [...document.querySelectorAll("[role=menuitem]")].find((one) => /window/i.test(one.textContent)); found?.setAttribute("data-smoke", "window"); return found?.textContent.trim()'));
    if (!item) { check('no menu offers a window that cannot open', true); await execute('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))'); return; }
    await click('[data-smoke="window"]');
    const title = await soon(() => windows('#general').at(-1), 6000);
    check(`"${item}" opens a window`, title, (await execute('return __watched.console')).filter((line) => /Detached|window/i.test(line)).join(' | ').slice(0, 300));
  },
  async ownPage() {
    await execute('document.querySelector(\'[aria-label="Settings"]\').click()');
    await waitFor(() => execute('const tab = document.getElementById("settings-tab-privacy"); tab?.click(); return Boolean(document.querySelector("#settings-panel a[href=\\"/privacy\\"]"))'), 'the link to the privacy page');
    const got = await newlyOpened(() => execute('document.querySelector("#settings-panel a[href=\\"/privacy\\"]").click()'));
    check('a page of Wabi in a new tab opens in the browser', got.join() === `${origin}/privacy`, JSON.stringify(got));
    await execute('document.querySelector(".wabi-settings-modal .settings-close").click()');
  },
  async restart() {
    const layout = () => execute('return JSON.stringify(Object.fromEntries(Object.keys(localStorage).filter((key) => key.startsWith("wabi:dock-layout")).map((key) => [key, JSON.parse(localStorage[key])])))').then(JSON.parse);
    await soon(() => execute('const stub = document.querySelector(".stub[aria-label=People]"); stub?.click(); return Boolean(stub)'));
    const wasOpen = await soon(() => seen('.right-panel .panel-stack-content'));
    await sleep(3000);
    const missing = (await execute('return __watched.console')).filter((line) => /Command \w+ not found/.test(line));
    check('the app asks for no command that does not exist', missing.length === 0, missing.join(' | ').slice(0, 300));
    const before = await layout();
    check('a changed layout is kept on this computer', wasOpen && Boolean(before['wabi:dock-layout:v1']), Object.keys(before).join());
    await invoke('host_quit').catch(() => {});
    await request('DELETE', `/session/${session}`).catch(() => {});
    await sleep(1500);
    await start();
    const after = await soon(layout, 20_000);
    check('and is there after a restart', JSON.stringify(after?.['wabi:dock-layout:v1']) === JSON.stringify(before['wabi:dock-layout:v1']));
  }
};
/** The one button in this place that leads to the browser. */
async function outside(place) {
  const found = await execute('const found = document.querySelector(arguments[0] + " [data-opens-browser]"); found?.scrollIntoView({ block: "center" }); return Boolean(found)', place);
  if (found) await click(`${place} [data-opens-browser]`);
}
async function everyLog() {
  let all = log;
  for (const entry of await readdir(scratch, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.log(\.|$)/.test(entry.name)) all += await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => '');
  }
  return all;
}
const openRoom = () => waitFor(() => execute('const room = [...document.querySelectorAll("button")].find((one) => /general/.test(one.textContent) && one.offsetParent); if (!document.querySelector(".composer__input")?.getBoundingClientRect().height) room?.click(); return document.querySelector(".composer__input")?.getBoundingClientRect().height > 0 && !document.getElementById("wabi-boot-shell")'), 'message box');

try {
  await waitFor(async () => (await request('GET', '/status')).ready, 'WebKit driver');
  await start();
  await waitFor(() => execute('return Boolean(document.querySelector(".choice")) && !document.getElementById("wabi-boot-shell")'), 'start page', 60_000);
  await waitFor(() => execute('if (!document.querySelector("#owner-name")) document.querySelector(".choice:not(:disabled)")?.click(); return Boolean(document.querySelector("#owner-name"))'), 'owner form');
  await execute('for (const [id, value] of Object.entries(arguments[0])) { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); }',
    { 'community-name': 'Dead ends', 'owner-name': 'dead_end_tester', 'owner-password': PASSWORD });
  await button('Make it');
  await waitFor(() => execute('return document.body.innerText.includes("Invite a friend")'), 'community ready', 60_000);
  await button('I know, get on with it');
  // The community is a new document: what `watch` puts into the page before that is gone with it.
  await waitFor(() => execute('return location.pathname === "/"'), 'the community opens');
  await watch();
  await openRoom();
  ({ token, origin } = await execute('for (const store of [sessionStorage, localStorage]) for (const key of Object.keys(store)) if (key.startsWith("wabi_auth_token:")) return { token: store.getItem(key), origin: decodeURIComponent(key.slice(16)) }'));
  const rooms = await api('/channels');
  room = (rooms.channels ?? rooms).find((one) => one.name === 'general').id;
  const only = process.env.WABI_SMOKE_ONLY?.split(',');
  for (const [name, run] of Object.entries(sections)) {
    if (only && !only.includes(name)) continue;
    try { await run(); } catch (error) {
      check(`${name}: finished`, false, error.message);
      await picture(`${name}-failure`).catch(() => {});
    }
    if (name !== 'restart') { await closeGlance().catch(() => {}); await openRoom(); }
  }
} catch (error) {
  check('the run finished', false, error.message);
  const shot = session && await request('GET', `/session/${session}/screenshot`).catch(() => null);
  if (shot) await writeFile(join(scratch, 'failure.png'), Buffer.from(shot, 'base64'));
} finally {
  if (session) {
    await writeFile(join(scratch, 'console.json'), JSON.stringify(await execute('return window.__watched').catch(() => null), null, 2));
    await invoke('host_quit').catch(() => {});
    await request('DELETE', `/session/${session}`).catch(() => {});
  }
  driver.kill();
  await writeFile(join(scratch, 'driver.log'), log);
}
assert.ok(existsSync(scratch));
console.log(`${failures.length ? 'FAILED' : 'PASS'} desktop dead ends. Evidence: ${scratch}`);
process.exitCode = failures.length ? 1 : 0;
