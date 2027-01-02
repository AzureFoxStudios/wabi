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
const finds = readFileSync('trial/whatCovers.js', 'utf8').replace(/export\s*\{[^}]*\};?/, '');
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
  await sleep(1500); shot('02-room'); const before = memory(); console.log('memory before', before.sum, before.all);
  // A moving background and a moving picture behind the chat, as somebody has them who likes that.
  await run('for(const k of new Set([...Object.keys(localStorage).filter(k=>/^wabi-theme/.test(k)),"wabi-theme"]))localStorage.setItem(k,JSON.stringify({theme_id:"storm",custom_theme:null}));localStorage.setItem("wabi.chatBackdrop",JSON.stringify({scene:"koi",motion:.65,dim:.16,frost:.32,version:2}));location.reload()');
  await sleep(3000); await until(() => run('return Boolean(document.querySelector(".composer__input")&&document.querySelector(".rail-apart button"))'), 'the room again'); console.log('theme', await run('return document.documentElement.dataset.theme+" "+getComputedStyle(document.documentElement).getPropertyValue("--bg-effect-effect")'));
  await sleep(2000); shot('02b-moving');
  await busy('Wabi alone, background moving');
  await run('document.querySelector(".rail-apart button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'); await sleep(1200); shot('02c-menu-without-discord'); await run('document.activeElement?.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))'); await sleep(600);
  const engine = async () => (await invoke('discord_engine')).v; console.log('engine', await engine());
  const press = (words) => until(() => run('const b=[...document.querySelectorAll(".discord-stage button")].find(b=>b.textContent.trim()===arguments[0]);b?.click();return Boolean(b)', [words]), words);
  const choice = join(home, 'data', 'chat.wabi.discordtrial', 'window-through-x11'), chosen = () => existsSync(choice) ? readFileSync(choice, 'utf8') : 'none';
  if (through) {
    say(await engine() === 'chromium-after-restart', 'on Wayland it would take a restart', await engine());
    await run('document.querySelector(".rail-apart button").click()'); await sleep(2500); shot('03-asks');
    say(!(await invoke('discord_news')).v.running, 'nothing runs before the answer');
    await press('Restart Wabi').catch((e) => console.log('the driver lost it:', String(e).slice(0, 120)));
    await until(() => chosen() === 'trying', 'Wabi started again, through X11', 40000); say(true, 'Wabi started again by itself, through X11', chosen());
    await sleep(9000); shot('03b-after-restart'); console.log(execFileSync('bash', ['-c', 'xwininfo -root -tree | grep -i trial; pgrep -a wabi-desktop']).toString());
    // The driver lost that one, so it is ended and the next start is the driver's own.
    session = undefined; driver.kill(); execFileSync('bash', ['-c', 'pkill -x wabi-desktop; sleep 3; pkill -9 -x wabi-desktop; true']); writeFileSync(choice, 'new'); drive();
    await until(async () => (await request('GET', '/status')).ready, 'driver'); await begin();
    await until(() => run('const b=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Open it");b?.click();return Boolean(b)'), 'the place can be opened again'); await sleep(1000);
    await until(() => run('return Boolean(document.querySelector(".discord-stage"))'), 'Discord opens by itself after the restart'); say(true, 'Discord opens by itself after the restart');
    say(await engine() === 'chromium-through-x11', 'Chromium shows it now', await engine());
  }
  const t0 = Date.now();
  if (!through) await run('document.querySelector(".rail-apart button").click()');
  if (await engine() === 'forbidden') { await sleep(1500); shot('03-honest-line'); say(!(await invoke('discord_news')).v.running, 'the honest line comes first'); await press('Open Discord'); }
  await sleep(300); shot('03-opening');
  await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 240000);
  console.log('ready after', Date.now() - t0, 'ms'); await sleep(9000); shot('04-discord');
  await busy('Discord in front, nobody touches it');
  console.log(JSON.stringify(await cover())); const during = memory(); console.log('memory with Discord', during.sum, during.all);
  // Nothing of ours may be in reach there: the surface is no window of Tauri's.
  // Right click on the tile: Wabi's menu lies over Discord.
  await run('document.querySelector(".rail-apart button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))');
  await sleep(1200); shot('05-menu-over-discord');
  say(white('05-menu-over-discord') < 20, 'no white line at the menu', white('05-menu-over-discord'));
  const menu = await run('const m=[...document.querySelectorAll("[role=menu]")].at(-1);return m&&m.getBoundingClientRect().toJSON()'); say(Boolean(menu), 'menu is open', JSON.stringify(menu));
  // A real press beside the menu: the surface takes none while it is open.
  if (!wayland) { mouse('mousemove', 900, 400); mouse('click', 1); await sleep(900); say(!(await run('return document.querySelectorAll("[role=menu]").length')), 'a press beside the menu closes it'); shot('05b-menu-closed'); }
  await run('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));document.activeElement?.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))'); await sleep(900);
  await run('window.dispatchEvent(new CustomEvent("wabi:open-settings",{cancelable:true}))'); await sleep(3000); shot('06-settings-over-discord');
  say(white('06-settings-over-discord') < 20, 'no white line at the settings', white('06-settings-over-discord'));
  const seen = await covers(); console.log('what covers it in the settings', JSON.stringify(seen));
  const at = seen.box; await invoke('discord_place', { place: { left: at[0], top: at[1], width: at[2], height: at[3], pageWidth: seen.page, cuts: [[300, 200, 400, 300]], dim: 0 } });
  await sleep(700); shot('06b-a-hole-by-hand');
  await run('document.activeElement?.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))'); await sleep(1500); shot('07-after-settings');
  // Typing into Discord's own sign-in, with the real mouse and keyboard.
  if (!wayland) {
  const win = execFileSync('xdotool', ['search', '--name', 'Trial|Wabi']).toString().trim().split('\n').at(-1);
  const geo = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', win]).toString().trim().split('\n').map((l) => l.split('=')));
  console.log('window', JSON.stringify(geo));
  // Typing and pressing in Discord's own page, with a real mouse: nothing is sent.
  mouse('mousemove', Number(geo.X) + 84 + 536, Number(geo.Y) + 375 - 37 + 36); mouse('click', 1); await sleep(400); mouse('type', 'nobody at all'); await sleep(900); shot('07b-typed');
  // Paste: in the form with the keys, and from the right-click menu.
  const clip = (text) => { const c = spawn('xclip', ['-selection', 'clipboard'], { stdio: ['pipe', 'ignore', 'ignore'] }); c.stdin.end(text); };
  clip('pasted@example.invalid'); await sleep(500); mouse('key', 'ctrl+a'); mouse('key', 'ctrl+v'); await sleep(900); shot('07c-ctrl-v');
  const own = await run('return getSelection().toString().length'); say(!own, 'Wabi got none of the keys', own);
  mouse('key', 'ctrl+a'); mouse('key', 'BackSpace'); mouse('click', 3); await sleep(900); mouse('mousemove_relative', 30, 65); await sleep(300); mouse('click', 1); await sleep(900); shot('07d-menu-paste');
  mouse('windowsize', win, 1000, 700); await sleep(2000); shot('08-smaller');
  mouse('windowsize', win, 1380, 860); await sleep(2000); shot('09-larger');
  }
  await run('document.querySelector(".rail-apart button").click()'); await sleep(1200); shot('10-back-in-wabi');
  say(!(await run('return Boolean(document.querySelector(".discord-stage"))')), 'Wabi is back');
  if (!wayland) {
    const w = execFileSync('xdotool', ['search', '--name', 'Trial|Wabi']).toString().trim().split('\n').at(-1), g = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', w]).toString().trim().split('\n').map((l) => l.split('=')));
    const c = await run('return document.querySelector(".composer__input").getBoundingClientRect().toJSON()');
    mouse('mousemove', Number(g.X) + c.left + 60, Number(g.Y) + c.top + c.height / 2); mouse('click', 1); await sleep(400); mouse('type', 'back at home'); await sleep(700); shot('10b-typed-in-wabi');
    say((await run('const c=document.querySelector(".composer__input");return c.value??c.textContent')).includes('back at home'), 'the keyboard is back in Wabi');
  }
  await run('document.querySelector(".rail-apart button").click()'); await sleep(1500); shot('11-discord-again');
  const again = await cover(); say(again.news.v.running && again.news.v.ready, 'Discord is where it was', JSON.stringify(again.news.v));
  if (through) say(chosen() === 'seen', 'a press into the window keeps the choice', chosen());
  await invoke('discord_close'); await sleep(4000); const after = memory(); console.log('memory after closing', after.sum, after.all);
  say(after.sum < during.sum - 50, 'closing gives the memory back');
  if (!wayland) {
    // The same once more with a way in for the trial: a notification that is pressed, and a file from another window.
    const at = join(home, 'data', 'chat.wabi.discordtrial', 'discord-engine', '45.8.3'); const { renameSync } = await import('node:fs');
    renameSync(join(at, 'electron'), join(at, 'electron-real')); writeFileSync(join(at, 'electron'), `#!/bin/sh\nexec "${at}/electron-real" --remote-debugging-port=9222 "$@"\n`, { mode: 0o755 });
    const page = (script) => execFileSync('bun', ['trial/cdp.mjs', 'https://discord.com', script]).toString().trim();
    const there = () => run('return Boolean(document.querySelector(".discord-stage"))');
    await run('document.querySelector(".rail-apart button").click()'); await sleep(1200); await run('document.querySelector(".rail-apart button").click()');
    await until(async () => (await invoke('discord_news')).v.ready, 'Discord is there', 90000); await sleep(8000);
    const fits = page('innerWidth+"x"+innerHeight'), stage = await run('const s=document.querySelector(".discord-stage").getBoundingClientRect();return Math.round(s.width)+"x"+Math.round(s.height)'); say(fits.endsWith(' ' + stage), 'Discord fills its place to the edge', fits + ' of ' + stage);
    console.log('browser name', page('navigator.userAgent')); say(!/wabi/i.test(page('navigator.userAgent+JSON.stringify(navigator.userAgentData?.brands)')), 'Discord does not hear of Wabi');
    { // A dialog that comes up by itself has the keyboard, and Discord gets it back.
      const w = execFileSync('xdotool', ['search', '--name', 'Trial|Wabi']).toString().trim().split('\n').at(-1), g = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', w]).toString().trim().split('\n').map((l) => l.split('='))), s = await run('return document.querySelector(".discord-stage").getBoundingClientRect().toJSON()');
      const f = page('const r=document.querySelector("input[name=email]").getBoundingClientRect();(r.left+r.width/2)+" "+(r.top+r.height/2)').split(' ').slice(-2).map(Number), held = () => page('"held:"+document.querySelector("input[name=email]").value').split('held:').at(-1);
      mouse('mousemove', Math.round(Number(g.X) + s.left + f[0]), Math.round(Number(g.Y) + s.top + f[1])); mouse('click', 1); await sleep(400); mouse('key', 'ctrl+a'); mouse('type', 'one'); await sleep(600); say(held() === 'one', 'typing in Discord', held());
      await run('window.dispatchEvent(new CustomEvent("wabi:open-settings",{cancelable:true}))'); await sleep(2500); mouse('type', 'two'); await sleep(600); say(held() === 'one', 'with the settings open Discord gets no keys', held());
      mouse('key', 'Escape'); await sleep(1500); const left = await run('return document.querySelectorAll("[role=dialog]").length'); if (left) { mouse('key', 'Escape'); await sleep(1500); } say(!(await run('return document.querySelectorAll("[role=dialog]").length')), 'Wabi does: Escape closes them'); mouse('type', 'three'); await sleep(600); say(held().endsWith('three'), 'and then Discord has them again', held()); }
    writeFileSync('/tmp/a list.txt', 'hello'); page('window.__d="nothing";addEventListener("dragover",e=>e.preventDefault(),true);addEventListener("drop",e=>{e.preventDefault();window.__d=[...e.dataTransfer.files].map(f=>f.name+" "+f.size+" "+e.clientX).join()},true);1');
    const source = spawn('python3', ['trial/drag.py', '/tmp/a list.txt', '1260', '30'], { env: { ...process.env, GDK_BACKEND: 'x11' }, stdio: 'inherit' }); await sleep(2500); shot('12-a-file-to-drag');
    const from = Object.fromEntries(execFileSync('xdotool', ['getwindowgeometry', '--shell', execFileSync('xdotool', ['search', '--name', 'drag me']).toString().trim().split('\n').at(-1)]).toString().trim().split('\n').map((l) => l.split('=')));
    mouse('mousemove', Number(from.X) + 50, Number(from.Y) + 40); await sleep(300); mouse('mousedown', 1); for (let i = 1; i <= 20; i++) { mouse('mousemove', Number(from.X) + 50 - i * 30, Number(from.Y) + 40 + i * 15); await sleep(40); } await sleep(500); shot('12b-over-discord'); mouse('mouseup', 1); await sleep(2000);
    const dropped = page('window.__d'); say(dropped.includes('a list.txt 5'), 'a file from another window lands on Discord', dropped); say(!(await run('return document.querySelectorAll("[role=dialog]").length')), 'and not in Wabi'); source.kill();
    // A notification: Discord goes to a room by itself. The first one after loading does not count.
    page('history.pushState({},"","/channels/@me");1'); await sleep(6000);
    await run('document.querySelector(".rail-apart button").click()'); await sleep(1000); page('history.pushState({},"","/channels/1/2");1'); await sleep(1200); say(!(await there()), 'a room pressed just before leaving does not call it back');
    await sleep(6000); console.log('libnotify', execFileSync('bash', ['-c', 'ldconfig -p | grep -c libnotify || true']).toString().trim(), page('Notification.permission+" "+location.pathname+" "+document.visibilityState')); console.log('asked', page('Notification.requestPermission().then(p=>{const n=new Notification("Mira",{body:"see you at eight"});window.__n=n;n.onclick=()=>{window.focus();window.__c=1;history.pushState({},"","/channels/1/3")};n.onshow=()=>window.__s=1;n.onerror=()=>window.__s="error";return p})')); setTimeout(() => console.log('shown and pressed', page('window.__s+" "+window.__c+" "+location.pathname')), 5000);
    await until(there, 'the pressed notification brings Discord to the front', 8000).then(() => say(true, 'the pressed notification brings Discord to the front'), () => say(false, 'the pressed notification brings Discord to the front')); await sleep(1500); shot('13-notification-pressed');
    await invoke('discord_close');
  }
  const kept = join(home, 'data', 'chat.wabi.discordtrial', 'discord'); console.log('kept in', kept, existsSync(kept) ? readdirSync(kept).join(' ') : 'nothing');
} catch (error) { failed++; console.log('FAIL', error); try { shot('99-failed'); } catch {} }
finally {
  if (session) await request('DELETE', `/session/${session}`).catch(() => {});
  driver.kill(); writeFileSync(join(shots, 'driver.log'), output); console.log(output.slice(-3000));
  process.exit(failed ? 1 : 0);
}
