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
  const look = () => execFileSync('ps', ['-eo', 'pid,ppid,pgid,sid,comm,args', '-ww']).toString().split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length > 4 && !/defunct/.test(c.join(' '))).map(([pid, ppid, pgid, sid, name, ...args]) => ({ pid: +pid, ppid: +ppid, pgid: +pgid, sid: +sid, name, args: args.join(' ') }));
  const X = (...c) => execFileSync(c[0], c.slice(1).map(String)).toString().trim(); const page = (script) => execFileSync('node', ['trial/cdp.mjs', 'https://discord.com', script]).toString().trim().split('page says:').at(-1).trim();
  const wabi = () => look().filter((p) => p.name.startsWith('wabi-desktop')).at(-1), helpers = () => look().filter((p) => p.args.includes('discord-engine'));
  await pressTile(); await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 240000); await sleep(4000);
  const w = wabi(), h = helpers(); console.log('Wabi', w.pid, 'group', w.pgid, '| helpers', h.length, 'groups', [...new Set(h.map((p) => p.pgid))].join());
  say(h.length > 2 && h.every((p) => p.pgid !== w.pgid), 'the helper has a group of its own');
  await invoke('discord_close'); await sleep(2500); say(!helpers().length, '"Close" ends all of it', `${helpers().length} left`);
  const again = async () => { if (await run('return Boolean(document.querySelector(".discord-stage"))')) await pressTile(); await sleep(800); await pressTile(); await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 90000); await sleep(4000); };
  const gone = async (ms) => { const from = Date.now(); while (Date.now() - from < ms) { if (!helpers().length) return Date.now() - from; await sleep(50); } return null; };
  const main = () => helpers().filter((p) => p.ppid === wabi().pid || !/--type=/.test(p.args))[0];
  renameSync(join(engineAt, 'electron'), join(engineAt, 'electron-real')); writeFileSync(join(engineAt, 'electron'), `#!/bin/sh\nexec "${engineAt}/electron-real" --remote-debugging-port=9222 --use-fake-device-for-media-stream "$@"\n`, { mode: 0o755 });
  // It hangs: stopped on purpose, so it neither hears nor answers.
  await again(); const first = main(); console.log('stopped', first.pid, first.args.slice(0, 90)); process.kill(first.pid, 'SIGSTOP'); await sleep(1500); shot('h1-hangs');
  let t = Date.now(); await invoke('discord_news'); const box = 'const c=document.querySelector(".composer__input");return c?(c.value??c.textContent):null';
  await run('[...document.querySelectorAll(".rail-apart button")].length'); await pressTile(); await sleep(900); shot('h2-wabi'); say(await run('return Boolean(document.querySelector(".composer__input"))&&!document.querySelector(".discord-stage")'), 'while it hangs: back in Wabi', `${Date.now() - t} ms`);
  const win = X('xdotool', 'search', '--name', 'Trial|Wabi').split('\n').at(-1); const at = await run('const r=document.querySelector(".composer__input").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]'); const w0 = X('xwininfo', '-id', win), o = (k) => Number(w0.match(new RegExp(k + ':\\s+(-?\\d+)'))[1]);
  X('xdotool', 'mousemove', Math.round(o('Absolute upper-left X') + at[0]), Math.round(o('Absolute upper-left Y') + at[1]), 'sleep', '0.1', 'mousedown', 1, 'sleep', '0.08', 'mouseup', 1, 'sleep', '0.4', 'type', '--delay', 40, 'still here'); await sleep(600); shot('h3-typed'); { const got = String(await run(box)); say(got.includes('still here'), 'while it hangs: writing in Wabi works', got); }
  await run('for(let i=0;i<30;i++)window.dispatchEvent(new Event("resize"));return 1'); await pressTile(); await sleep(1200);
  const closer = await run('const b=document.querySelector(".discord-end");return b?b.getBoundingClientRect().toJSON():null'); console.log('"Close" at', JSON.stringify(closer));
  t = Date.now(); if (closer) X('xdotool', 'mousemove', Math.round(o('Absolute upper-left X') + closer.left + closer.width / 2), Math.round(o('Absolute upper-left Y') + closer.top + closer.height / 2), 'sleep', '0.1', 'mousedown', 1, 'sleep', '0.08', 'mouseup', 1); else await invoke('discord_close');
  const took = await gone(8000); shot('h4-closed'); say(took !== null && took < 4500, 'one that hangs is ended by "Close"', `${took} ms, ${helpers().length} left`); say(!(await invoke('discord_news')).v.running, 'and Wabi knows it');
  // Closed and opened again at once while the old one hangs: only one at a time, and what it kept is there.
  await again(); page('document.cookie="wabitrial=1;max-age=900;path=/";localStorage.setItem("x","1");1'); await sleep(31000); const old = main(); process.kill(old.pid, 'SIGSTOP'); await sleep(500); await invoke('discord_close'); await sleep(300); await again();
  say(!look().some((p) => p.pid === old.pid) && helpers().filter((p) => !/--type=/.test(p.args)).length === 1, 'opened again at once: the old one is gone', helpers().filter((p) => !/--type=/.test(p.args)).map((p) => p.pid).join()); { const kept = page('document.cookie.includes("wabitrial=1")'); say(/true/.test(kept), 'and what Discord kept is there', kept); }
  // Wabi quits while it hangs.
  console.log('quit when closed:', JSON.stringify(await invoke('desktop_close_behavior', { quitOnClose: true }))); process.kill(main().pid, 'SIGSTOP'); await sleep(500); const me = wabi().pid; X('wmctrl', '-i', '-c', '0x' + Number(win).toString(16)); { const ms = await gone(9000); await sleep(1500); say(ms !== null, 'Wabi quits: one that hangs ends too', `${ms} ms`); say(!look().some((p) => p.pid === me), 'and Wabi is gone'); }
} catch (e) { failed++; console.log('FAIL', e, output.slice(-1500)); } finally { console.log(failed ? `${failed} FAILED` : 'all good'); driver.kill(); process.exit(0); }
