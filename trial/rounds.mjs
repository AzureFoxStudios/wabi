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
  // The question stays open, and the person goes on in Wabi or in Discord.
  await askFor(1); await sleep(2000); shot('s1-question'); let id = questions().at(-1), g = where(id);
  const open1 = await presses(); shot('s2-pressed-discord'); await wabiRoom(); shot('s3-pressed-wabi'); const open2 = await presses(); shot('s4-pressed-discord-again'); still();
  say(open1 >= 36 && open2 >= 36, 'Discord takes presses while the question is open', `${open1}/40, after a press on Wabi ${open2}/40, questions still open: ${questions().length}`);
  const stack = execFileSync('bash', ['-c', 'xprop -root _NET_CLIENT_LIST_STACKING; true']).toString().trim(); console.log(stack, '| wabi', Number(win).toString(16), '| question', Number(id).toString(16));
  const above = () => { const list = (execFileSync('bash', ['-c', 'xprop -root _NET_CLIENT_LIST_STACKING; true']).toString().match(/0x[0-9a-f]+/g) ?? []).map(Number); return questions().length > 0 && questions().every((q) => list.indexOf(q) > list.indexOf(Number(win))); };
  const state = async (what) => { const n = await presses(); say(n >= 36 && above(), `the question stays in sight and Discord takes presses ${what}`, `in sight: ${above()}, presses ${n}/40`); };
  await state('after a press on Wabi');
  mouse('windowminimize', win); await sleep(1500); mouse('windowactivate', win); await sleep(1500); still(); await state('after minimizing Wabi');
  { const other = spawn('xmessage', ['-geometry', '1390x880+0+0', 'x'], { stdio: 'ignore' }); await sleep(2000); mouse('windowactivate', win); await sleep(1500); await state('after another program and back'); other.kill(); await sleep(600); }
  await fresh(); { const other = spawn('xmessage', ['-geometry', '1390x880+0+0', 'x'], { stdio: 'ignore' }); await sleep(1500); askFor(1); await sleep(2000); shot('s5-asked-behind'); mouse('windowactivate', win); await sleep(1500); await state('when it came while another program was in front'); other.kill(); await sleep(600); }
  // A stand-in call, with the question left open and after it: hung up with the mouse.
  page('(async()=>{document.getElementById("sheet")?.remove();const a=window.__a=new RTCPeerConnection(),b=new RTCPeerConnection();a.onicecandidate=e=>e.candidate&&b.addIceCandidate(e.candidate);b.onicecandidate=e=>e.candidate&&a.addIceCandidate(e.candidate);a.createDataChannel("x");await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);await new Promise(r=>setTimeout(r,1500));const k=document.createElement("button");k.id="hang";k.style.cssText="position:fixed;left:270px;bottom:70px;width:32px;height:32px;z-index:2147483647;background:red";document.body.append(k);window.__hung="in the call, "+a.connectionState;k.onclick=()=>{a.close();b.close();k.remove();window.__hung="left"};return window.__hung})()');
  mouse('mousemove', Math.round(L + 286), Math.round(T + H - 86), 'sleep', '0.2', 'mousedown', 1, 'sleep', '0.1', 'mouseup', 1); await sleep(600); { const hung = page('window.__hung'); say(hung === 'left', 'the red button ends a call while the question is open', hung); }
  let deaf = 0; const rounds = 9;
  for (let n = 0; n < rounds; n++) {
    await fresh(); const before = await presses(), times = 1 + n % 3, no = n === 7; askFor(times); await sleep(2000); const seen = questions().length; let given = 0;
    for (; given < 4 && questions().length; given++) { answer(questions().at(-1), no); await sleep(1300); }
    const after = await presses(); still(); if (after < 36) deaf++;
    console.log(`round ${n + 1}: asked ${times}x, ${seen} question(s) seen, answered ${given}x with ${no ? 'no' : 'yes'} by mouse, got ${page('JSON.stringify(window.__m)')}, presses before ${before}/40, after ${after}/40`);
  }
  say(deaf === 0, 'Discord takes presses after the question', `deaf in ${deaf} of ${rounds} rounds`);
} catch (error) { failed++; console.log('FAIL', error); try { shot('99-failed'); } catch {} }
finally {
  if (session) await request('DELETE', `/session/${session}`).catch(() => {});
  driver.kill(); writeFileSync(join(shots, 'driver.log'), output); console.log(output.slice(-3000));
  process.exit(failed ? 1 : 0);
}
