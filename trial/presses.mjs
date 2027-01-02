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
  const corner = [0, 0.7, 0.4, 1];
  shot('p1'); await every('every 20 pixels, as it opens');
  await run('document.querySelector(".rail-apart button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'); await sleep(900); mouse('mousemove', 900, 300); mouse('click', 1); await sleep(900); await every('after a menu of Wabi’s', 20, corner);
  await run('window.dispatchEvent(new CustomEvent("wabi:open-settings",{cancelable:true}))'); await sleep(2500); mouse('key', 'Escape'); await sleep(1500); await every('after the settings', 20, corner);
  await pressTile(); await sleep(900); await pressTile(); await sleep(1500); await every('after hiding and showing', 20, corner);
  { const other = spawn('xmessage', ['-name', 'other', '-geometry', '+1250+20', 'x'], { stdio: 'ignore' }); await sleep(1500); await every('another program had the keyboard', 20, corner); other.kill(); await sleep(500); }
  // Joining: the page asks for the microphone, once or three times at once, and somebody says yes.
  const answer = () => { const list = execFileSync('bash', ['-c', 'xwininfo -root -tree | grep -iE "electron|wabi|discord|has no name" | grep -vE " 1x1\\+| 10x10\\+" | head -20']).toString(); const ids = [...list.matchAll(/^\s+(0x[0-9a-f]+) (.*)$/gm)].map((m) => m[2].slice(0, 90)); return ids.join('\n      '); };
  const ask = (n) => page(`window.__m=[];for(let i=0;i<${n};i++)navigator.mediaDevices.getUserMedia({audio:true}).then(s=>{(window.__streams??=[]).push(s);window.__m.push("yes")},e=>window.__m.push(e.name));1`);
  for (const times of [3]) {
    ask(times); await sleep(2500); shot('p2-microphone-' + times); console.log('windows while it asks:\n     ', answer());
    for (let i = 0; i < times + 1 && JSON.parse(page('JSON.stringify(window.__m)')).length < times; i++) {
      const ids = execFileSync('bash', ['-c', 'xdotool search --onlyvisible --class electron; true']).toString().trim().split('\n').filter(Boolean); console.log('      visible', ids.join(' '));
      const box = ids.map((id) => Object.fromEntries(execFileSync('bash', ['-c', `xdotool getwindowgeometry --shell ${id}; true`]).toString().trim().split('\n').map((l) => l.split('=')))).filter((b) => Number(b.WIDTH) > 150 && Number(b.WIDTH) < 800 && Number(b.HEIGHT) > 50 && Number(b.HEIGHT) < 400).at(-1);
      if (box) { mouse('windowfocus', box.WINDOW); await sleep(300); mouse('key', 'Return'); } await sleep(1200);
    }
    console.log('microphone', page('JSON.stringify(window.__m)')); shot('p3-after-' + times); await sleep(1000); await every('after the question for the microphone', 20, corner); await every('and everywhere', 40);
    await pressTile(); await sleep(900); await pressTile(); await sleep(1500); await every('after that, hidden and shown', 20, corner);
  }
  // A stand-in call between two ends in the page, and hanging up with the mouse.
  console.log('call', page('(async()=>{const s=await navigator.mediaDevices.getUserMedia({audio:true}),a=new RTCPeerConnection(),b=new RTCPeerConnection();a.onicecandidate=e=>e.candidate&&b.addIceCandidate(e.candidate);b.onicecandidate=e=>e.candidate&&a.addIceCandidate(e.candidate);const au=new Audio();b.ontrack=e=>{au.srcObject=e.streams[0];au.play()};s.getTracks().forEach(t=>a.addTrack(t,s));await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);const outs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==="audiooutput");let sink="none";try{await au.setSinkId(outs.at(-1)?.deviceId??"default");sink="ok"}catch(e){sink=e.name}await new Promise(r=>setTimeout(r,2000));document.getElementById("sheet")?.remove();const k=document.createElement("button");k.id="hang";k.textContent="hang up";k.style.cssText="position:fixed;left:270px;bottom:70px;width:32px;height:32px;z-index:2147483647;background:red";document.body.append(k);k.onclick=()=>{const t=performance.now();s.getTracks().forEach(t=>t.stop());a.close();b.close();au.pause();au.srcObject=null;window.__hung="ended in "+(performance.now()-t).toFixed(1)+" ms"};window.__hung="still in the call";return a.connectionState+", sound out "+sink})()'));
  await sleep(20000); { const g = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', win]).toString().trim().split('\n').map((l) => l.split('='))), s = await run('return document.querySelector(".discord-stage").getBoundingClientRect().toJSON()'); mouse('mousemove', Math.round(Number(g.X) + s.left + 286), Math.round(Number(g.Y) + s.top + s.height - 86)); await sleep(300); shot('p4-in-the-call'); mouse('click', 1); await sleep(800); const hung = page('window.__hung'); say(hung.startsWith('ended'), 'hanging up', hung); }
  for (const side of ['right', 'left']) { await run('const k="wabi.railSide";1'); }
} catch (error) { failed++; console.log('FAIL', error); try { shot('99-failed'); } catch {} }
finally {
  if (session) await request('DELETE', `/session/${session}`).catch(() => {});
  driver.kill(); writeFileSync(join(shots, 'driver.log'), output); console.log(output.slice(-3000));
  process.exit(failed ? 1 : 0);
}
