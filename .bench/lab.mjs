// The real Linux app on a screen of its own: start it, make a place, open the chat in a window.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const sh = (cmd, ...args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `!${e.status} ${String(e.stdout || '').trim()} ${String(e.stderr || '').trim().slice(0, 200)}`; } };
export const shots = process.env.SHOTS || '/tmp/shots';
mkdirSync(shots, { recursive: true });
export async function startApp(binary, { port = 47340, extraEnv = {}, join: other } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'panel-lab-'));
  for (const name of ['data', 'config', 'cache', 'home']) mkdirSync(join(scratch, name));
  const env = { ...process.env, HOME: join(scratch, 'home'), LANG: 'C.UTF-8', XDG_DATA_HOME: join(scratch, 'data'), XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost', TAURI_WEBVIEW_AUTOMATION: 'true', WEBKIT_DISABLE_DMABUF_RENDERER: '1', ...extraEnv };
  const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const app = { log: '', scratch, session: null };
  for (const stream of [driver.stdout, driver.stderr]) stream.on('data', (data) => { app.log += data; });
  const request = app.request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    const { value } = await response.json();
    if (!response.ok || value?.error) throw new Error(`${method} ${path}: ${JSON.stringify(value).slice(0, 400)}`);
    return value;
  };
  app.run = (script, ...args) => request('POST', `/session/${app.session}/execute/sync`, { script, args });
  app.runAsync = (script, ...args) => request('POST', `/session/${app.session}/execute/async`, { script, args });
  app.handles = () => request('GET', `/session/${app.session}/window/handles`);
  app.show = (handle) => request('POST', `/session/${app.session}/window`, { handle });
  app.until = async (ready, what, timeout = 30_000) => {
    let last;
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) { const answer = await Promise.resolve().then(ready).catch((error) => { last = error; }); if (answer) return answer; }
    throw new Error(`Timed out: ${what}${last ? ` (${last.message.slice(0, 300)})` : ''}`);
  };
  app.press = (selector, words) => app.until(() => app.run(`const found = [...document.querySelectorAll(arguments[0])].find((one) => new RegExp(arguments[1], 'i').test(one.getAttribute('aria-label') || one.textContent.trim()) && one.getBoundingClientRect().height && !one.disabled); found?.click(); return Boolean(found)`, selector, words), `${selector} "${words}"`);
  app.picture = async (name) => writeFileSync(join(shots, `${name}.png`), Buffer.from(await request('GET', `/session/${app.session}/screenshot`), 'base64'));
  app.type = async (selector, text) => { const element = await request('POST', `/session/${app.session}/element`, { using: 'css selector', value: selector }); await request('POST', `/session/${app.session}/element/${Object.values(element)[0]}/value`, { text }); };
  app.stop = async () => {
    if (app.session) { await app.run('window.__TAURI_INTERNALS__?.invoke("host_quit").catch(() => {})').catch(() => {}); await request('DELETE', `/session/${app.session}`).catch(() => {}); }
    try { process.kill(-driver.pid); } catch { /* ended */ }
  };
  await app.until(async () => (await request('GET', '/status')).ready, 'driver');
  app.session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { pageLoad: 60_000, script: 120_000 } } } })).sessionId;
  await app.until(() => app.run('return Boolean(document.querySelector(".choice")) && !document.getElementById("wabi-boot-shell")'), 'start page', 90_000);
  const fill = (values) => app.run('for (const [selector, value] of Object.entries(arguments[0])) { const input = document.querySelector(selector); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); }', values);
  app.fill = fill;
  if (other) {
    // Not a place of its own: an address, a name and a password.
    await app.press('.choice', 'invitation');
    await app.until(() => app.run('return Boolean(document.querySelector("#join-address"))'), 'the address field');
    await fill({ '#join-address': other.address });
    await app.run('document.querySelector("#join-address").closest("form").requestSubmit()');
    await app.until(() => app.run('return Boolean(document.querySelector("input[type=password]"))'), 'the sign-in page', 60_000).catch(async (error) => { await app.picture('no-sign-in'); throw error; });
    await sleep(1500);
    await fill({ 'input[autocomplete="username"]': other.name, 'input[type="password"]': other.password });
    await app.run('document.querySelector("input[type=password]").closest("form").requestSubmit()');
  } else {
  await app.until(() => app.run('if (!document.querySelector("#owner-name")) document.querySelector(".choice:not(:disabled)")?.click(); return Boolean(document.querySelector("#owner-name"))'), 'owner form');
  await fill({ '#community-name': 'Panel lab', '#owner-name': 'mira', '#owner-password': 'Disposable-Panel-Lab-2027!' });
  await app.press('button', '^Make it$');
  await app.until(() => app.run('return document.body.innerText.includes("Invite a friend")'), 'the place', 90_000);
  await app.press('button', '^I know, get on with it$');
  }
  await app.until(() => app.run(`const box = document.querySelector('.composer__input'); if (!box?.getBoundingClientRect().height) [...document.querySelectorAll('button')].find((one) => /general/.test(one.textContent) && one.offsetParent)?.click(); return box?.getBoundingClientRect().height > 0 && !document.getElementById('wabi-boot-shell')`), 'the chat');
  app.main = await request('GET', `/session/${app.session}/window`);
  app.menu = () => app.until(() => app.run(`const room = [...document.querySelectorAll('button')].find((one) => /general/.test(one.textContent) && one.offsetParent);
    if (!document.querySelector('[role=menuitem]')) room?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 300 }));
    return [...document.querySelectorAll('[role=menuitem]')].map((one) => one.textContent.trim()).join('|')`), 'the channel’s menu');
  app.openWindow = async () => {
    const before = new Set(await app.handles());
    await app.menu();
    await app.press('[role=menuitem]', '^Open in a new window');
    const handle = await app.until(async () => (await app.handles()).find((one) => !before.has(one)), 'a second window');
    await app.show(handle);
    await app.until(() => app.run('return document.querySelector(".composer__input")?.getBoundingClientRect().height > 0'), 'the chat in the window', 40_000);
    return handle;
  };
  return app;
}
