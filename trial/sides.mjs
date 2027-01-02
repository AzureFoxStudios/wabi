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

  const [L, T, W, H, WX, WY] = await at();
  // The corner where Discord has "Voice Connected", 10 px apart.
  async function corner(what) {
    await sheet(); const want = []; let args = [];
    for (let y = H - 175; y < H; y += 10) for (let x = 5; x < 340; x += 10) { want.push([x, Math.round(y)]); args.push('mousemove', Math.round(L + x), Math.round(T + y), 'click', 1, 'sleep', '0.01'); }
    mouse(...args); await sleep(500); const got = page('window.__got.join(" ")').split(' ').map((p) => p.split(',').map(Number)); const lost = want.filter(([x, y]) => !got.some(([a, b]) => Math.abs(a - x) < 2 && Math.abs(b - y) < 2));
    say(!lost.length, what, `${want.length - lost.length} of ${want.length}${lost.length ? ', lost x ' + Math.min(...lost.map((p) => p[0])) + '..' + Math.max(...lost.map((p) => p[0])) + ' y ' + Math.min(...lost.map((p) => p[1])) + '..' + Math.max(...lost.map((p) => p[1])) + ' of ' + Math.round(H) : ''}`); if (lost.length) shot('lost-' + what.replace(/\W+/g, '-'));
  }
  const alive = (what) => { const v = page('(async()=>{let n=0,go=true;const f=()=>{n++;go&&requestAnimationFrame(f)};requestAnimationFrame(f);await new Promise(r=>setTimeout(r,1000));go=false;return document.visibilityState+", "+n+" pictures in a second, focus "+document.hasFocus()})()'); say(v.startsWith('visible') && Number(v.match(/, (\d+) /)[1]) > 5, 'it is drawn ' + what, v); };
  const tileAt = await run('const r=document.querySelector(".rail-apart .server-pill").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]');
  const hover = async () => { mouse('mousemove', Math.round(WX + tileAt[0]), Math.round(WY + tileAt[1])); await sleep(1500); shot('h-tooltip'); };
  alive('as it opens');

  const questions = () => (execFileSync('bash', ['-c', 'xprop -root _NET_CLIENT_LIST_STACKING; true']).toString().match(/0x[0-9a-f]+/g) ?? []).map(Number).filter((id) => id !== Number(win) && !/xmessage|portal/i.test(execFileSync('bash', ['-c', `xprop -id ${id} WM_CLASS; true`]).toString()));
  const geometry = (id) => Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', id]).toString().trim().split('\n').map((l) => l.split('=')).map(([k, v]) => [k, Number(v)]));
  const presses = async () => { await sheet(); let args = []; for (let n = 0; n < 40; n++) args.push('mousemove', Math.round(L + 20 + (n % 10) * 32), Math.round(T + H - 160 + Math.floor(n / 10) * 40), 'click', 1, 'sleep', '0.02'); mouse(...args); await sleep(400); return page('window.__got.join(" ")||"-"').split(' ').filter((p) => p !== '-').length; };

  // Where a window really is: xdotool counts the frame twice.
  const where = (id) => { if (!id) throw new Error('no such window'); const t = execFileSync('xwininfo', ['-id', id]).toString(), n = (k) => Number(t.match(new RegExp(k + ':\\s+(-?\\d+)'))[1]); return { X: n('Absolute upper-left X'), Y: n('Absolute upper-left Y'), WIDTH: n('Width'), HEIGHT: n('Height') }; };
  const answer = (id, no = false) => { const g = where(id); mouse('mousemove', Math.round(g.X + g.WIDTH * (no ? 0.75 : 0.25)), Math.round(g.Y + g.HEIGHT * (g.HEIGHT > 120 ? 0.47 : 0.77)), 'sleep', '0.15', 'mousedown', 1, 'sleep', '0.08', 'mouseup', 1); };
  const still = () => { const g = where(win); if (Math.abs(g.X - WX) > 3 || Math.abs(g.Y - WY) > 3) throw new Error(`the window moved to ${g.X},${g.Y}`); };
  const fresh = async () => { await invoke('discord_close'); await sleep(2500); execFileSync('bash', ['-c', `find ${JSON.stringify(home)} -name allowed.json -delete`]); if (await run('return Boolean(document.querySelector(".discord-stage"))')) await pressTile(); await sleep(600); await pressTile(); await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 90000); await sleep(4000); };
  const askFor = (times) => page(`window.__m=[];for(let i=0;i<${times};i++)setTimeout(()=>navigator.mediaDevices.getUserMedia({audio:true}).then(()=>window.__m.push("yes"),e=>window.__m.push(e.name)),i*150);1`);
  const wabiRoom = async () => { mouse('mousemove', WX + 42, WY + 420, 'sleep', '0.1', 'mousedown', 1, 'sleep', '0.08', 'mouseup', 1); await sleep(900); };

  // Every 20 pixels of the surface, with the rail on either side and the channel list narrow and wide.
  const box = (css) => run('const r=document.querySelector(arguments[0])?.getBoundingClientRect();return r&&[r.left,r.top,r.width,r.height]', [css]);
  async function all(what) {
    await sheet(); const [l, t, w, h] = await box('.discord-stage'); const want = []; let args = [];
    for (let y = 10; y < h; y += 20) for (let x = 10; x < w; x += 20) { want.push([x, y]); args.push('mousemove', Math.round(WX + l + x), Math.round(WY + t + y), 'click', 1, 'sleep', '0.012'); if (args.length > 400) { mouse(...args); args = []; } }
    if (args.length) mouse(...args); await sleep(500); const got = new Set(page('window.__got.join(" ")').split(' ')); const lost = want.filter(([x, y]) => { for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) if (got.has(`${x + a},${y + b}`)) return false; return true; });
    still(); say(!lost.length, what, `${want.length - lost.length} of ${want.length} arrived, surface ${[l, t, w, h].map(Math.round)}${lost.length ? ', lost ' + lost.slice(0, 20).join(' ') : ''}`); if (lost.length) shot('lost-' + what.replace(/\W+/g, '-'));
  }
  const width = async (by) => { const [l, t, w, h] = await box('.resize-handle-channel'); const x = Math.round(WX + l + w / 2), y = Math.round(WY + t + 300); mouse('mousemove', x, y, 'sleep', '0.2', 'mousedown', 1, 'sleep', '0.2'); for (let n = 1; n <= 10; n++) mouse('mousemove', Math.round(x + by * n / 10), y, 'sleep', '0.03'); mouse('mouseup', 1); await sleep(900); return Math.round((await box('.channel-sidebar, .sidebar-container, [class*=sidebar]'))?.[2] ?? 0) + ', handle ' + Math.round((await box('.resize-handle-channel'))[0]); };
  const side = async (word) => { await run('window.dispatchEvent(new CustomEvent("wabi:navigate",{detail:{view:"settings",section:"layout"}}))'); await until(() => run('const b=[...document.querySelectorAll("[aria-labelledby=layout-rail-side] button,[aria-labelledby=layout-rail-side] [role=radio],[aria-labelledby=layout-rail-side] label")].find(b=>b.textContent.trim()===arguments[0]);b?.click();return Boolean(b)', [word]), 'rail side ' + word, 20000); await sleep(600); shot('side-' + word); await run('document.activeElement?.blur()'); mouse('key', 'Escape'); await sleep(1500); };
  for (const word of ['Left', 'Right']) {
    if (word === 'Right') { await pressTile(); await sleep(900); await side(word); }
    for (const [name, by] of [['narrow', word === 'Left' ? -300 : 300], ['wide', word === 'Left' ? 400 : -400]]) {
      if (await box('.discord-stage')) { await pressTile(); await sleep(900); } console.log('list', name, await width(by)); shot(`w-${word}-${name}`); await pressTile(); await sleep(1500);
      const rail = await box('.rail-apart'); await all(`rail ${word} (at ${Math.round(rail[0])}), channel list ${name}`);
    }
  }
  // The stand-in call with everything a real one has: the microphone, a connection, a WebSocket, a sound put out by setSinkId.
  await fresh(); askFor(1); await sleep(1800); answer(questions().at(-1)); await sleep(1300);
  const started = spawn('node', ['trial/cdp.mjs', 'https://discord.com', '(async()=>{document.getElementById("sheet")?.remove();const s=await navigator.mediaDevices.getUserMedia({audio:true}),a=new RTCPeerConnection(),b=new RTCPeerConnection();a.onicecandidate=e=>e.candidate&&b.addIceCandidate(e.candidate);b.onicecandidate=e=>e.candidate&&a.addIceCandidate(e.candidate);const au=new Audio();b.ontrack=e=>{au.srcObject=e.streams[0];au.play()};s.getTracks().forEach(t=>a.addTrack(t,s));await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);let sink;try{await au.setSinkId("default");sink="ok"}catch(e){sink=e.name}let ws="";const w=new WebSocket("wss://gateway.discord.gg/?v=9&encoding=json");await new Promise(r=>{w.onopen=()=>{ws="open";r()};w.onerror=()=>{ws="refused";r()}});w.onclose=()=>{window.__ws="closed"};await new Promise(r=>setTimeout(r,2000));const k=document.createElement("button");k.style.cssText="position:fixed;left:270px;bottom:70px;width:32px;height:32px;z-index:2147483647;background:red";document.body.append(k);window.__hung="still in it";k.onclick=()=>{const t=performance.now();s.getTracks().forEach(t=>t.stop());a.close();b.close();w.close();au.pause();window.__hung="left in "+(performance.now()-t).toFixed(1)+" ms"};return a.connectionState+", sound "+sink+", WebSocket "+ws})()']); let told = ''; started.stdout.on('data', (d) => { told += d; }); await new Promise((r) => started.on('close', r)); console.log('call', told.trim());
  await sleep(60000); { const [l, t, , h] = await box('.discord-stage'); mouse('mousemove', Math.round(WX + l + 286), Math.round(WY + t + h - 86), 'sleep', '0.2', 'mousedown', 1, 'sleep', '0.1', 'mouseup', 1); await sleep(900); const hung = page('window.__hung'); say(hung.startsWith('left'), 'the call ends with a press after a minute', `${hung}, WebSocket ${page('window.__ws||"still open"')}`); }
} catch (error) { failed++; console.log('FAIL', error); try { shot('99-failed'); } catch {} }
finally {
  if (session) await request('DELETE', `/session/${session}`).catch(() => {});
  driver.kill(); writeFileSync(join(shots, 'driver.log'), output); console.log(output.slice(-3000));
  process.exit(failed ? 1 : 0);
}
