import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [binary, shots] = process.argv.slice(2);
const home = mkdtempSync(join(tmpdir(), 'discord-trial-'));
for (const name of ['data', 'config', 'cache']) mkdirSync(join(home, name));
const port = 47900;
const env = { ...process.env, XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), TAURI_WEBVIEW_AUTOMATION: 'true', WABI_SKIP_VIEWER_TEST: '1' };
let output = '', driver; const drive = () => { driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); for (const s of [driver.stdout, driver.stderr]) s.on('data', (d) => (output += d)); }; drive();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let session;
async function request(method, path, body) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const v = (await r.json()).value;
  if (!r.ok || v?.error) throw new Error(`${method} ${path}: ${JSON.stringify(v)}`);
  return v;
}
const run = (script, args = []) => request('POST', `/session/${session}/execute/sync`, { script, args });
const invoke = (command, args = {}) => request('POST', `/session/${session}/execute/async`, { script: 'const done=arguments[2];window.__TAURI_INTERNALS__.invoke(arguments[0],arguments[1]).then(v=>done({v}),e=>done({e:String(e)}))', args: [command, args] });
async function until(check, what, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await check(); if (v) return v; } catch (e) { if (!/no such frame/.test(String(e))) console.log('…', String(e).slice(0, 200)); } await sleep(250); }
  throw new Error('waited too long: ' + what);
}
const wayland = process.env.SCREEN === 'wayland', through = process.env.SCREEN === 'xwayland';
const shot = (name) => wayland || through ? execFileSync('python3', ['trial/shot.py', join(shots, `${name}.png`)]) : execFileSync('import', ['-window', 'root', join(shots, `${name}.png`)]);
const finds = '';
const covers = () => run(finds + ';const s=document.querySelector(".discord-stage");const a=s.getBoundingClientRect();return {found:whatCovers(s,[a.left,a.top,a.width,a.height]),box:[a.left,a.top,a.width,a.height],page:innerWidth}');
const mouse = (...args) => execFileSync('xdotool', args.map(String));
const cover = async () => ({ news: await invoke('discord_news'), stage: await run('const s=document.querySelector(".discord-stage");return s&&s.getBoundingClientRect().toJSON()') });
function memory() {
  const all = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).flatMap((pid) => {
    try {
      const pss = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0);
      return [{ pid, name: readFileSync(`/proc/${pid}/comm`, 'utf8').trim(), mb: Math.round(pss / 1024) }];
    } catch { return []; }
  }).filter((p) => /wabi|WebKit|electron/i.test(p.name));
  return { sum: all.reduce((n, p) => n + p.mb, 0), all: all.map((p) => `${p.name}:${p.mb}`).join(' ') };
}
const white = (name, box) => Number(execFileSync('python3', ['-c', 'import sys;from PIL import Image;i=Image.open(sys.argv[1]).convert("RGB");print(sum(1 for p in i.getdata() if p in((246,245,244),(244,243,242),(245,244,243),(250,249,248))))', join(shots, name + '.png')]).toString());
const ticks = () => Object.fromEntries(readdirSync('/proc').filter((p) => /^\d+$/.test(p)).flatMap((pid) => { try { const t = readFileSync(`/proc/${pid}/stat`, 'utf8'); const name = t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')); const f = t.slice(t.lastIndexOf(')') + 2).split(' '); return /wabi-desktop|WebKit|Xvfb|kwin|electron/i.test(name) ? [[`${name}:${pid}`, Number(f[11]) + Number(f[12])]] : []; } catch { return []; } }));
async function busy(what, seconds = 15) { const a = ticks(); await sleep(seconds * 1000); const b = ticks(); console.log('processor', what, Object.keys(b).map((k) => `${k} ${((b[k] - (a[k] ?? 0)) / seconds).toFixed(1)}%`).join('  ')); }
let failed = 0;
const say = (ok, what, more = '') => { console.log(ok ? 'ok  ' : 'FAIL', what, more); if (!ok) failed++; };
try {
  await until(async () => (await request('GET', '/status')).ready, 'driver');
  const begin = async () => { session = (await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { implicit: 0, pageLoad: 60000, script: 80000 } } } })).sessionId; }; await begin();
  await until(() => run('return Boolean(document.querySelector(".desktop-communities h1"))&&!document.getElementById("wabi-boot-shell")'), 'start page');
  shot('01-start');
  await run('document.querySelector(".choice").click()');
  await until(() => run('return Boolean(document.querySelector("#owner-name"))'), 'form');
  await run("for(const [id,value] of Object.entries(arguments[0])){const i=document.getElementById(id);i.value=value;i.dispatchEvent(new Event('input',{bubbles:true}))}", [{ 'community-name': 'Trial place', 'owner-name': 'trial_owner', 'owner-password': 'Disposable-Trial-2027!' }]);
  const click = (label) => until(() => run('const b=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===arguments[0]&&!b.disabled);b?.click();return Boolean(b)', [label]), label);
  await click('Make it'); await click('I know, get on with it');
  await until(() => run('return Boolean(document.querySelector(".composer__input"))'), 'the room');
  const tile = await until(() => run('const b=[...document.querySelectorAll(".rail-apart button")][0];return b&&b.getBoundingClientRect().toJSON()'), 'the Discord tile');

  const engineAt = join(home, 'data', 'chat.wabi.discordtrial', 'discord-engine', '45.8.3'); const { renameSync } = await import('node:fs');
  const pressTile = () => run('document.querySelector(".rail-apart button").click()'); await sleep(1500);
  await pressTile(); await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 240000); await invoke('discord_close'); await sleep(3000);
  renameSync(join(engineAt, 'electron'), join(engineAt, 'electron-real')); writeFileSync(join(engineAt, 'electron'), `#!/bin/sh\nexec "${engineAt}/electron-real" --remote-debugging-port=9222 --use-fake-device-for-media-stream "$@"\n`, { mode: 0o755 });
  const page = (script) => execFileSync('node', ['trial/cdp.mjs', 'https://discord.com', script]).toString().trim().split('page says:').at(-1).trim();
  if (await run('return Boolean(document.querySelector(".discord-stage"))')) await pressTile(); await sleep(800); await pressTile(); await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 90000); await sleep(7000);
  const win = execFileSync('xdotool', ['search', '--name', 'Trial|Wabi']).toString().trim().split('\n').at(-1); mouse('windowsize', win, 1200, 832); await sleep(2000);
  // A sheet over the stand-in page that writes down every whole press: down, up and click.
  const sheet = () => page('(()=>{document.getElementById("sheet")?.remove();const s=document.createElement("div");s.id="sheet";s.style.cssText="position:fixed;inset:0;z-index:2147483647";document.body.append(s);window.__got=[];s.addEventListener("click",e=>{window.__got.push(e.clientX+","+e.clientY)});return 1})()');
  async function every(what, step = 20, part = [0, 0, 1, 1]) {
    await sheet(); const g = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', win]).toString().trim().split('\n').map((l) => l.split('='))), s = await run('return document.querySelector(".discord-stage").getBoundingClientRect().toJSON()');
    const want = []; let args = [];
    for (let y = Math.round(s.height * part[1]) + step / 2; y < s.height * part[3]; y += step) for (let x = Math.round(s.width * part[0]) + step / 2; x < s.width * part[2]; x += step) { want.push(`${x},${y}`); args.push('mousemove', Math.round(Number(g.X) + s.left + x), Math.round(Number(g.Y) + s.top + y), 'click', 1, 'sleep', '0.012'); if (args.length > 400) { mouse(...args); args = []; } }
    if (args.length) mouse(...args); await sleep(500);
    const got = new Set(page('window.__got.join(" ")').split(' ')), near = (w) => { const [x, y] = w.split(',').map(Number); for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (got.has(`${x + a},${y + b}`)) return true; return false; };
    const lost = want.filter((w) => !near(w)); say(!lost.length, what, `${want.length - lost.length} of ${want.length} presses arrived${lost.length ? ', lost: ' + lost.slice(0, 40).join(' ') : ''} (stage ${Math.round(s.width)}x${Math.round(s.height)})`);
    if (lost.length) shot('lost-' + what.replace(/\W+/g, '-')); return lost;
  }

  const at = async () => { const g = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', win]).toString().trim().split('\n').map((l) => l.split('='))), s = await run('return document.querySelector(".discord-stage").getBoundingClientRect().toJSON()'); return [Number(g.X) + s.left, Number(g.Y) + s.top, s.width, s.height, Number(g.X), Number(g.Y)]; };
  const press = async (x, y, hold) => { mouse('mousemove', Math.round(x), Math.round(y)); await sleep(60); mouse('mousedown', 1); await sleep(hold); mouse('mouseup', 1); await sleep(250); };
  // A button as a person presses it: the hand comes from Wabi, which has the keyboard, and stays down for a moment.
  const button = (css, extra = '') => page(`(()=>{document.getElementById("sheet")?.remove();document.getElementById("area")?.remove();const a=document.createElement("div");a.id="area";a.style.cssText="position:fixed;left:0;right:0;bottom:0;height:300px;z-index:2147483647;${css}";const k=document.createElement("button");k.id="hang";k.textContent="x";k.style.cssText="position:absolute;left:270px;bottom:70px;width:32px;height:32px;background:red;${extra}";a.append(k);document.body.append(a);window.__log=[];for(const t of ["pointerdown","mousedown","pointerup","mouseup","pointercancel","lostpointercapture","click","pointerenter","blur"])k.addEventListener(t,()=>window.__log.push(t));window.onblur=()=>window.__log.push("window blur");window.onfocus=()=>window.__log.push("window focus");return 1})()`);
  const [L, T, W, H, WX, WY] = await at(), phone = [L + 286, T + H - 86], wabiSpot = [WX + 300, WY + 15];
  for (const [css, name] of [['', 'plain'], ['-webkit-app-region:drag', 'in an area that drags a window'], ['opacity:0;transition:opacity .1s', 'seen only while the mouse is over it']]) for (const hold of [0, 40, 120, 400]) {
    button(css); if (name.startsWith('seen')) page('(()=>{const a=document.getElementById("area");a.onmouseenter=a.onmousemove=()=>a.style.opacity=1;return 1})()');
    let good = 0; const times = 5;
    for (let n = 0; n < times; n++) { await press(...wabiSpot, 30); mouse('windowfocus', win); await sleep(200); page('window.__log=[];1'); await press(...phone, hold); const log = JSON.parse(page('JSON.stringify(window.__log)')); if (log.includes('click')) good++; else console.log('      lost:', log.join(' ')); }
    say(good === times, `a press of ${hold} ms, ${name}`, `${good} of ${times}`);
  }
  // A page that doesn't want to be closed, as Discord's may be in a call, and then the way out.
  button(''); page('(()=>{window.addEventListener("beforeunload",e=>{e.preventDefault();e.returnValue="x"});return 1})()'); await press(...phone, 80);
  console.log('popped out:', page('(()=>{const w=window.open("about:blank","CALL","popup");return w===null?"null":typeof w})()'));
  console.log('call', page('(async()=>{const s=window.__s=await navigator.mediaDevices.getUserMedia({audio:true});return s.active})()'));
  const count = () => execFileSync('bash', ['-c', 'pgrep -fc electron-real || true']).toString().trim();
  console.log('processes before', count()); let t = performance.now(); await invoke('discord_close'); while (Number(count()) > 0 && performance.now() - t < 15000) await sleep(100);
  say(Number(count()) === 0, 'Close Discord ends a page that says no', `${Math.round(performance.now() - t)} ms, ${count()} processes left`);
} catch (error) { failed++; console.log('FAIL', error); try { shot('99-failed'); } catch {} }
finally {
  if (session) await request('DELETE', `/session/${session}`).catch(() => {});
  driver.kill(); writeFileSync(join(shots, 'driver.log'), output); console.log(output.slice(-3000));
  process.exit(failed ? 1 : 0);
}
