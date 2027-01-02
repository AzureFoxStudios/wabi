// The real app on Windows: make a place, press Discord, real mouse and keys, pictures of the whole screen.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [binary, shots] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = join(process.env.LOCALAPPDATA, 'chat.wabi.discordtrial');
const hands = spawn('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', 'trial/hands.ps1'], { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = []; createInterface({ input: hands.stdout }).on('line', (l) => waiting.shift()?.(l));
const hand = (...what) => new Promise((r) => { waiting.push((l) => { if (l.startsWith('FAULT')) console.log('hand', what.join(' '), l); r(l); }); hands.stdin.write(what.join('\t') + '\n'); });
const shot = (name) => hand('shot', join(shots, name + '.png'));
let failed = 0;
const say = (ok, what, more = '') => { console.log(ok ? 'ok  ' : 'FAIL', what, more); if (!ok) failed++; };
async function until(check, what, ms = 60000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await check(); if (v) return v; } catch (e) { last = e; } await sleep(250); } throw new Error(`waited too long: ${what} ${last ?? ''}`); }
async function reach(folder, starts) {
  const port = await until(() => readFileSync(join(folder, 'EBWebView', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(), 'a port in ' + folder);
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((p) => p.type === 'page' && starts.test(p.url)), 'the page in ' + folder);
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; });
  let n = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); open.get(d.id)?.(d); open.delete(d.id); };
  return (expression, userGesture = true) => new Promise((r, no) => { const id = ++n; const t = setTimeout(() => no(new Error('no answer: ' + expression.slice(0, 80))), 90000); open.set(id, (d) => { clearTimeout(t); d.result?.exceptionDetails ? no(new Error(JSON.stringify(d.result.exceptionDetails.exception?.description ?? d.result.exceptionDetails))) : r(d.result?.result?.value); }); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, userGesture, awaitPromise: true, returnByValue: true } })); });
}
const app = spawn(binary, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0 --remote-allow-origins=* --use-fake-device-for-media-stream', RUST_LOG: 'info' }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = ''; for (const s of [app.stdout, app.stderr]) s.on('data', (d) => (output += d)); app.on('exit', (c) => console.log('the app ended', c));
try {
  let wabi = await reach(local, /tauri/);
  const invoke = (command, args = {}) => wabi(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  await until(() => wabi('Boolean(document.querySelector(".desktop-communities h1"))&&!document.getElementById("wabi-boot-shell")'), 'start page');
  say((await hand('find', 'Wabi Discord trial')) !== '0', 'the window is there'); await hand('move', 40, 20, 1400, 900); await hand('front'); await sleep(800); await shot('01-start');
  await wabi('document.querySelector(".choice").click()'); await until(() => wabi('Boolean(document.querySelector("#owner-name"))'), 'form');
  await wabi(`for(const [id,value] of Object.entries(${JSON.stringify({ 'community-name': 'Trial place', 'owner-name': 'trial_owner', 'owner-password': 'Disposable-Trial-2027!' })})){const i=document.getElementById(id);i.value=value;i.dispatchEvent(new Event('input',{bubbles:true}))}`);
  const click = (label) => until(() => wabi(`(()=>{const b=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===${JSON.stringify(label)}&&!b.disabled);b?.click();return Boolean(b)})()`), label);
  await click('Make it'); await click('I know, get on with it');
  await until(() => wabi('Boolean(document.querySelector(".composer__input"))'), 'the room', 120000); await sleep(1500); await shot('02-room');
  console.log('memory before', await hand('memory'));
  say(await invoke('discord_engine') === 'chromium', 'Windows has Chromium already', await invoke('discord_engine'));
  const tile = () => wabi('document.querySelector(".rail-apart button").click()'), news = () => invoke('discord_news');
  const stage = () => wabi('(()=>{const s=document.querySelector(".discord-stage");return s&&s.getBoundingClientRect().toJSON()})()');
  const at = async (x, y) => { const s = await stage(), dense = await wabi('devicePixelRatio'); await hand('at', Math.round((s.left + x) * dense), Math.round((s.top + y) * dense)); await sleep(200); };
  const press = async () => { await hand('down'); await sleep(60); await hand('up'); await sleep(400); };
  const pick = async (label) => { const r = await until(() => wabi(`(()=>{const b=[...document.querySelectorAll(".discord-asks button")].find(b=>b.textContent.trim()===${JSON.stringify(label)});const r=b?.getBoundingClientRect();return r&&[r.left+r.width/2,r.top+r.height/2]})()`), 'the button ' + label, 8000); await sleep(900); const dense = await wabi('devicePixelRatio'); await hand('at', Math.round(r[0] * dense), Math.round(r[1] * dense)); await sleep(150); await press(); await sleep(800); };
  const t0 = Date.now(); await tile(); await sleep(300); await shot('03-opening');
  await until(async () => (await news()).ready, 'Discord is there', 90000); console.log('ready after', Date.now() - t0, 'ms'); await sleep(8000); await shot('04-discord');
  let discord = await reach(join(local, 'discord'), /^https:\/\/discord\.com/);
  console.log('browser name', await discord('navigator.userAgent+" | "+JSON.stringify(navigator.userAgentData?.brands??[])'));
  console.log('in reach there', await discord('JSON.stringify([typeof window.__TAURI_INTERNALS__,typeof window.ipc,typeof window.chrome?.webview?.postMessage,Object.keys(window.chrome?.webview?.hostObjects??{})])'));
  const fits = async () => [await discord('innerWidth+"x"+innerHeight'), await wabi('(()=>{const s=document.querySelector(".discord-stage").getBoundingClientRect();return Math.round(s.width)+"x"+Math.round(s.height)})()')];
  let f = await fits(); say(f[0] === f[1], 'Discord fills its place to the edge', f.join(' of '));
  console.log('memory with Discord', await hand('memory'));
  const menus = () => wabi('document.querySelectorAll("[role=menu]").length');
  await wabi('document.querySelector(".rail-apart button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'); await sleep(1200); await shot('05-menu-over-discord'); say(await menus(), 'the menu is open');
  await at(700, 400); await press(); await sleep(700); say(!(await menus()), 'a press beside the menu closes it'); await shot('05b-menu-closed');
  await wabi('window.dispatchEvent(new CustomEvent("wabi:open-settings",{cancelable:true}))'); await sleep(3000); await shot('06-settings-over-discord');
  await wabi('document.activeElement?.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))'); await sleep(1500); await shot('07-after-settings');
  // The sign-in form, with a real mouse. Nothing is sent.
  const field = await discord('(()=>{const i=document.querySelector("input[name=email]");const r=i?.getBoundingClientRect();return r&&[r.left+r.width/2,r.top+r.height/2]})()'); console.log('field', field);
  if (field) {
    const held = () => discord('document.querySelector("input[name=email]").value'), typing = () => wabi('document.querySelector(".composer__input")?.textContent??""');
    await at(...field); await press(); await hand('keys', 'nobody at all'); await sleep(700); say(await held() === 'nobody at all', 'typing lands in Discord', await held()); await shot('07b-typed');
    await hand('clip', 'pasted@example.invalid'); await hand('keys', '^a'); await hand('keys', '^v'); await sleep(700); say(await held() === 'pasted@example.invalid', 'pasting with the keys', await held());
    await hand('right'); await sleep(900); await shot('07c-right-click'); await hand('keys', '{ESC}');
    await discord('window.__p="nothing";addEventListener("paste",e=>{window.__p=[...e.clipboardData.files].map(f=>f.type+" "+f.size).join()||"no files"},true);1'); await hand('picture'); await hand('keys', '^v'); await sleep(700); say(/^image\/png \d/.test(await discord('window.__p')), 'a picture from the clipboard arrives', await discord('window.__p'));
    say(!(await typing()), 'Wabi got none of the keys');
    // What the page gets without anybody saying yes.
    const read = 'navigator.clipboard.readText().then(t=>"GIVEN "+t,e=>"no: "+e.name)'; await hand('clip', 'secret'); await sleep(6000);
    let got = await discord(read, false); say(got.startsWith('no'), 'the clipboard stays shut while nobody presses', got);
    await discord(`window.__c="nothing";addEventListener("mouseup",()=>${read}.then(t=>{window.__c=t}),{once:true});1`); await at(...field); await press(); await sleep(1000); got = await discord('window.__c'); say(got === 'GIVEN secret', 'and opens for a press', got);
    await sleep(6000); got = await discord(read, false); say(got.startsWith('no'), 'and is shut again later', got); await shot('07d-clipboard');
    for (const want of ['{video:{mandatory:{chromeMediaSource:"desktop"}}}', '{video:{mandatory:{chromeMediaSource:"desktop",chromeMediaSourceId:"screen:0:0"}}}', '{audio:{mandatory:{chromeMediaSource:"desktop"}},video:{mandatory:{chromeMediaSource:"desktop"}}}', '{video:{mandatory:{chromeMediaSource:"screen"}}}']) {
      got = await Promise.race([sleep(4000).then(() => 'WAITS for the person'), discord(`navigator.mediaDevices.getUserMedia(${want}).then(s=>{const r="GIVEN "+s.getTracks().map(t=>t.kind+" "+t.label).join();s.getTracks().forEach(t=>t.stop());return r},e=>"no: "+e.name)`, false)]); say(!got.startsWith('GIVEN'), 'no old way to the screen', got); }
    await shot('07e-old-ways'); await hand('keys', '{ESC}');
  }
  await hand('move', 40, 20, 1000, 700); await sleep(1800); await shot('08-smaller'); f = await fits(); say(f[0] === f[1], 'smaller', f.join(' of '));
  await hand('move', 40, 20, 1400, 900); await sleep(1800); await shot('09-larger'); f = await fits(); say(f[0] === f[1], 'larger', f.join(' of '));
  await hand('show', 6); await sleep(1500); await hand('show', 9); await hand('front'); await sleep(1500); await shot('09b-back-from-the-taskbar'); f = await fits(); say(f[0] === f[1], 'back from the taskbar', f.join(' of '));
  if (field) { await hand('keys', 'z'); await sleep(500); say((await discord('document.querySelector("input[name=email]").value')).includes('z'), 'and the keyboard is where it was'); }
  if (field) {
    const held = () => discord('document.querySelector("input[name=email]").value'), dialogs = () => wabi('document.querySelectorAll("[role=dialog]").length');
    await at(...field); await press(); await hand('keys', '^a'); await hand('keys', 'one'); await sleep(500); say(await held() === 'one', 'typing in Discord', await held());
    await wabi('window.dispatchEvent(new CustomEvent("wabi:open-settings",{cancelable:true}))'); await sleep(2500); await hand('keys', 'two'); await sleep(600); say(await held() === 'one', 'with the settings open Discord gets no keys', await held());
    await hand('keys', '{ESC}'); await sleep(1500); if (await dialogs()) { await hand('keys', '{ESC}'); await sleep(1500); } say(!(await dialogs()), 'Wabi does: Escape closes them'); await hand('keys', 'three'); await sleep(600); say((await held()).endsWith('three'), 'and then Discord has them again', await held());
  }
  await discord('{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["hello"]));a.download="from discord.txt";document.body.append(a);a.click()};1'); await sleep(2500); await shot('09c-a-download'); { const at = join(process.env.USERPROFILE, 'Downloads', 'from discord.txt'); say(existsSync(at), 'a file made in the page lands in the downloads', at); } await hand('keys', '{ESC}');
  // A file from another window.
  writeFileSync(join(process.env.RUNNER_TEMP, 'a list.txt'), 'hello');
  await discord('window.__d="nothing";addEventListener("dragover",e=>e.preventDefault(),true);addEventListener("drop",e=>{e.preventDefault();window.__d=[...e.dataTransfer.files].map(f=>f.name+" "+f.size).join()},true);1');
  const source = spawn('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', 'trial/drag.ps1', join(process.env.RUNNER_TEMP, 'a list.txt')]); await sleep(4000); await shot('10-a-file-to-drag');
  const [ox, oy] = (await hand('size')).split(' ').map(Number); const to = (x, y) => hand('at', x - ox, y - oy);
  await to(120, 100); await sleep(300); await hand('down'); for (let i = 1; i <= 25; i++) { await to(120 + i * 26, 100 + i * 16); await sleep(40); } await sleep(400); await shot('10b-over-discord'); await hand('up'); await sleep(1500); source.kill();
  const dropped = await discord('window.__d'); say(dropped === 'a list.txt 5', 'a file from another window lands on Discord', dropped); say(!(await wabi('document.querySelectorAll("[role=dialog]").length')), 'and not in Wabi');
  // The whole screen and back.
  await discord('document.documentElement.requestFullscreen().then(()=>1)'); await sleep(2500); await shot('11-whole-screen'); const size = await discord('innerWidth+"x"+innerHeight+" of "+screen.width+"x"+screen.height'); say(size.split(' of ')[0] === size.split(' of ')[1], 'a video gets the whole screen', size);
  await discord('document.exitFullscreen().then(()=>1)'); await sleep(2500); await shot('11b-and-back'); f = await fits(); say(f[0] === f[1], 'and gives it back', f.join(' of '));
  // A dense screen, while it runs, and Wabi's own zoom.
  console.log('dense', await hand('dense', 2)); await sleep(4000); await hand('move', 20, 20, 1700, 980); await sleep(2000); await shot('11c-dense'); f = await fits(); say(f.map((x) => x.split('x').map(Number)).reduce((a, b) => a.every((n, i) => Math.abs(n - b[i]) <= 1)), 'on a dense screen', f.join(' of ') + ' at ' + await wabi('devicePixelRatio') + ' and ' + await discord('devicePixelRatio'));
  const field2 = await discord('(()=>{const r=document.querySelector("input[name=email]").getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()'); await at(...field2); await press(); await hand('keys', '^a'); await hand('keys', 'dense'); await sleep(500); say((await discord('document.querySelector("input[name=email]").value')) === 'dense', 'a press lands where it should there');
  await wabi('document.querySelector(".rail-apart button").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'); await sleep(1200); await shot('11d-dense-menu'); await at(600, 300); await press(); await sleep(500); say(!(await menus()), 'the menu closes there too');
  await hand('dense', 0); await sleep(3000); await hand('move', 40, 20, 1400, 900); await sleep(1500); f = await fits(); say(f[0] === f[1], 'and back on a plain one', f.join(' of ') + ' at ' + await wabi('devicePixelRatio')); await shot('11e-plain-again');
  // What WebView2 asks the person by itself.
  console.log('before asking', await discord('Notification.permission')); await discord('Notification.requestPermission().then(p=>{window.__n=p});1'); await sleep(1500); say((await discord('window.__n')) === 'granted', 'Discord may notify', await discord('window.__n+" "+Notification.permission'));
  await discord('{const n=new Notification("Mira",{body:"see you at eight"});window.__k=n;n.onshow=()=>{window.__o="shown"};n.onerror=()=>{window.__o="error"};n.onclick=()=>{window.__c="pressed"}};1'); await sleep(2500); await shot('11f-a-notification'); console.log('notification', await discord('window.__o'));
  { const [ox, oy] = (await hand('size')).split(' ').map(Number); await hand('at', 1650 - ox, 995 - oy); await sleep(300); await press(); await sleep(1500); console.log('notification pressed', await discord('window.__c')); await hand('front'); }
  await discord('navigator.mediaDevices.getUserMedia({audio:true}).then(()=>{window.__m="given"},e=>{window.__m=e.name});1'); await sleep(2000); await shot('11g-asks-for-the-microphone'); await pick('Not now'); console.log('microphone', await discord('window.__m'));
  await discord('navigator.mediaDevices.getDisplayMedia({video:true}).then(s=>{window.__s="given";s.getTracks().forEach(t=>t.stop())},e=>{window.__s=e.name});1'); await sleep(3500); await shot('11h-asks-what-to-share'); await hand('keys', '{ESC}'); await sleep(800); console.log('share', await discord('window.__s')); await hand('front');
  await discord('document.cookie="wabitrial=1;max-age=90000;path=/";1');
  // Back to Wabi, typing there, and Discord again.
  const there = () => wabi('Boolean(document.querySelector(".discord-stage"))');
  await tile(); await sleep(1200); say(!(await there()), 'Wabi is back'); await shot('12-back-in-wabi');
  const dense = await wabi('devicePixelRatio'), c = await wabi('document.querySelector(".composer__input").getBoundingClientRect().toJSON()'); await hand('at', Math.round((c.left + 60) * dense), Math.round((c.top + c.height / 2) * dense)); await press(); await hand('keys', 'back at home'); await sleep(700); await shot('12b-typed-in-wabi');
  say((await wabi('(()=>{const c=document.querySelector(".composer__input");return c.value??c.textContent})()')).includes('back at home'), 'the keyboard is back in Wabi');
  await discord('history.pushState({},"","/channels/@me");1'); await sleep(6500); await tile(); await sleep(1500); say((await news()).ready && await there(), 'Discord is where it was', JSON.stringify(await news())); await shot('13-discord-again');
  await tile(); await sleep(1000); await discord('history.pushState({},"","/channels/1/2");1'); await sleep(1200); say(!(await there()), 'a room pressed just before leaving does not call it back');
  await sleep(6000); await discord('history.pushState({},"","/channels/1/3");1'); await until(there, 'a room later does', 8000).then(() => say(true, 'a notification brings Discord to the front'), () => say(false, 'a notification brings Discord to the front')); await sleep(1000); await shot('14-came-forward'); console.log('in front', await hand('who'));
  // A title with a number, and a link out.
  await discord('document.title="(3) Discord";1'); await sleep(600); say((await news()).unread === 3, 'the number from the title', JSON.stringify(await news()));
  const edge = () => execFileSync('tasklist', ['/fi', 'imagename eq msedge.exe', '/nh']).toString().includes('msedge'); const had = edge();
  await discord('{const a=document.createElement("a");a.href="https://example.com/";a.target="_blank";document.body.append(a);a.click()};1'); await sleep(6000); await shot('15-a-link-out'); say((await discord('location.host')) === 'discord.com', 'a link out leaves Discord where it is'); console.log('browser open before and after', had, edge());
  await hand('front'); await invoke('discord_close'); await sleep(4000); const after = await hand('memory'); console.log('memory after closing', after); say(!/2discord/.test(after), 'closing ends every process of it');
  await sleep(500); if (await there()) await tile(); await sleep(500); await tile(); await until(async () => (await news()).ready, 'Discord opens once more', 60000); await sleep(5000); await shot('16-once-more'); say(true, 'Discord opens once more');
  discord = await reach(join(local, 'discord'), /^https:\/\/discord\.com/); say((await discord('document.cookie')).includes('wabitrial=1'), 'what Discord kept is still there, so a sign-in stays');

  // In whose name does a frame from elsewhere ask? Ours says no at once to any address but Discord's, so "WAITS" or "GIVEN" means it passed for Discord.
  const port = readFileSync(join(local, 'discord', 'EBWebView', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(), targets = async () => (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const wire = async (t) => { const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; }); let n = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); open.get(d.id)?.(d); }; return (method, params = {}, ms = 5000) => new Promise((r) => { const id = ++n; open.set(id, r); setTimeout(() => r({ late: true }), ms); ws.send(JSON.stringify({ id, method, params })); }); };
  const main = await wire((await targets()).find((t) => t.type === 'page' && t.url.startsWith('https://discord.com'))); await main('Page.enable'); await main('Page.setBypassCSP', { enabled: true }); await main('Page.reload'); await sleep(9000);
  const evaluate = async (to, expression, userGesture = false) => { const d = await to('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }); return d.late ? 'WAITS' : d.result?.result?.value ?? JSON.stringify(d.result?.exceptionDetails?.exception?.description ?? d); };
  console.log('frame put in', await evaluate(main, '(()=>{const f=document.createElement("iframe");f.style.cssText="position:fixed;left:100px;top:100px;width:500px;height:300px;z-index:2147483647;background:white";f.allow="microphone; camera; clipboard-read; fullscreen; display-capture";f.src="https://example.com/";document.body.append(f);return 1})()')); await sleep(5000);
  const inner = (await targets()).find((t) => t.type === 'iframe' && t.url.startsWith('https://example.com')); console.log('frame', inner ? inner.url : JSON.stringify((await targets()).map((t) => [t.type, t.url.slice(0, 60)])));
  if (inner) { const frame = await wire(inner); const secret = 'navigator.clipboard.readText().then(t=>"GIVEN "+t,e=>"no: "+e.name+" "+e.message)'; await hand('clip', 'secret');
    await evaluate(frame, `window.__c="nothing";addEventListener("mouseup",()=>${secret}.then(t=>{window.__c=t}));1`); await at(350, 250); await press(); await sleep(2000); let got = await evaluate(frame, 'window.__c'); say(got.startsWith('no'), 'a frame from elsewhere gets no clipboard with a press into it', got); await shot('17-frame');
    got = await evaluate(frame, 'navigator.mediaDevices.getUserMedia({audio:true}).then(()=>"GIVEN",e=>"no: "+e.name)', true); say(got.startsWith('no'), 'and no microphone, without a question', got); await shot('18-frame-microphone'); await hand('keys', '{ESC}'); await sleep(500);
    got = await evaluate(frame, 'document.documentElement.requestFullscreen().then(()=>"full",e=>"no: "+e.message)', true); await sleep(1500); await shot('19-frame-full'); say(got === 'full', 'a video in a frame can fill the screen', got); await evaluate(frame, 'document.exitFullscreen().then(()=>1,()=>0)');
    const where = await evaluate(main, 'performance.timeOrigin'); await sleep(6000); await evaluate(frame, 'for(let i=0;i<5;i++)window.open("https://discord.com/login?again");1'); await evaluate(main, 'for(let i=0;i<5;i++)window.open("https://discord.com/login?again");1'); await sleep(4000); say((await evaluate(main, 'performance.timeOrigin')) === where, 'Discord is not started over without a press');
    // A "no" to a frame must not count for Discord itself, and a yes to Discord not for a frame. Also after a restart.
    const mic = 'navigator.mediaDevices.getUserMedia({audio:true}).then(s=>{s.getTracks().forEach(t=>t.stop());return "GIVEN"},e=>"no: "+e.name)';
    let own = await evaluate(main, mic, true); await shot('20-discord-after-the-frame'); say(own === 'WAITS', 'after the no to a frame Discord itself still gets the question', own);
    await evaluate(main, 'window.__p=0;addEventListener("click",()=>window.__p++,true);1'); await at(700, 620); await press(); await press(); console.log('presses that reach Discord while the question is open', await evaluate(main, 'window.__p'), 'of 2'); await shot('20b-pressed');
    await pick('Not now');
    const reopen = async () => { await invoke('discord_close'); await sleep(4000); if (await there()) await tile(); await sleep(600); await tile(); await until(async () => (await news()).ready, 'Discord once more', 90000); await sleep(8000);
      const list = async () => { const q = readFileSync(join(local, 'discord', 'EBWebView', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); return (await fetch(`http://127.0.0.1:${q}/json`)).json(); };
      const top = await wire((await list()).find((t) => t.type === 'page' && t.url.startsWith('https://discord.com'))); await top('Page.enable'); await top('Page.setBypassCSP', { enabled: true }); await top('Page.reload'); await sleep(9000);
      const frameIn = async () => { await evaluate(top, '(()=>{const f=document.createElement("iframe");f.style.cssText="position:fixed;left:100px;top:300px;width:500px;height:300px;z-index:2147483647;background:white";f.allow="microphone; camera; clipboard-read; fullscreen; autoplay";f.src="https://example.com/";document.body.append(f);return 1})()'); await sleep(5000); return wire((await list()).find((t) => t.type === 'iframe' && t.url.startsWith('https://example.com'))); }; return { top, frameIn }; };
    let now = await reopen(); own = await evaluate(now.top, mic, true); await shot('21-after-a-restart'); say(own === 'WAITS', 'after a restart too', own);
    await pick('Allow'); await shot('22-allowed'); own = await evaluate(now.top, mic, true); say(own === 'GIVEN', 'after "Allow" Discord has the microphone', own);
    let f2 = await now.frameIn(); got = await evaluate(f2, mic, true); await shot('23-frame-after-the-yes'); say(got.startsWith('no'), 'a frame gets none, also after Discord got a yes', got); own = await evaluate(now.top, mic, true); say(own === 'GIVEN', 'and Discord still has it', own);
    now = await reopen(); f2 = await now.frameIn(); got = await evaluate(f2, mic, true); say(got.startsWith('no'), 'the same after a restart', got); own = await evaluate(now.top, mic, true); say(own === 'GIVEN', 'and Discord still has it then', own);
    // Sound in a frame: pressed by a person, and by itself.
    const sound = 'new Promise(r=>{const c=new AudioContext(),b=c.createBuffer(1,8000,8000),d=new DataView(new ArrayBuffer(44+8000));[[0,"RIFF"],[8,"WAVEfmt "],[36,"data"]].forEach(([o,t])=>[...t].forEach((x,i)=>d.setUint8(o+i,x.charCodeAt(0))));d.setUint32(4,8036,true);d.setUint32(16,16,true);d.setUint16(20,1,true);d.setUint16(22,1,true);d.setUint32(24,8000,true);d.setUint32(28,8000,true);d.setUint16(32,1,true);d.setUint16(34,8,true);d.setUint32(40,8000,true);const a=new Audio(URL.createObjectURL(new Blob([d.buffer],{type:"audio/wav"})));a.play().then(()=>r("plays"),e=>r("no: "+e.name))})';
    console.log('sound in a frame that nobody pressed', await evaluate(f2, sound)); await evaluate(f2, `window.__s="nothing";addEventListener("mouseup",()=>${sound}.then(t=>{window.__s=t}));1`); await at(300, 450); await press(); await sleep(1500); got = await evaluate(f2, 'window.__s'); say(got === 'plays', 'sound in a frame plays when somebody presses it', got);
    // Mail links, in the same window and in a new one.
    const mails = () => { try { return readFileSync('C:\\mails.txt', 'utf8').split('\n').map((l) => l.trim()).filter(Boolean); } catch { return []; } };
    writeFileSync('C:\\mail.cmd', '@echo %1>>C:\\mails.txt\r\n'); execFileSync('reg', ['add', 'HKCU\\Software\\Classes\\mailto', '/ve', '/d', 'URL:mailto', '/f']); execFileSync('reg', ['add', 'HKCU\\Software\\Classes\\mailto', '/v', 'URL Protocol', '/d', '', '/f']); execFileSync('reg', ['add', 'HKCU\\Software\\Classes\\mailto\\shell\\open\\command', '/ve', '/d', 'cmd.exe /c C:\\mail.cmd "%1"', '/f']);
    await evaluate(now.top, '(()=>{[["one",""],["two","_blank"]].forEach(([n,t],i)=>{const a=document.createElement("a");a.href="mailto:"+n+"@example.invalid";a.target=t;a.textContent=n;a.style.cssText="position:fixed;left:650px;top:"+(40+i*80)+"px;width:120px;height:60px;background:white;z-index:2147483647";document.body.append(a)});return 1})()');
    const asks = () => execFileSync('tasklist', ['/fi', 'imagename eq OpenWith.exe', '/nh']).toString().split('OpenWith').length - 1, away = async () => { await hand('keys', '{ESC}'); await sleep(700); try { execFileSync('taskkill', ['/im', 'OpenWith.exe', '/f'], { stdio: 'ignore' }); } catch {} await sleep(1200); await hand('front'); await sleep(500); };
    for (const [name, y] of [['two', 150], ['one', 70], ['two', 150]]) { await away(); await at(710, y); await press(); await sleep(5000); await shot('24-mail-' + name); say(asks() === 1, `a pressed mail link asks which program, once (${name === 'one' ? 'same window' : 'new window'})`, `${asks()} times`); }
    await away(); await sleep(11000); await evaluate(now.top, '[...document.querySelectorAll("a[href^=mailto]")].forEach(a=>a.click());1'); await sleep(5000); console.log('mail links a script presses, without a press', asks(), 'times');
  }
} catch (error) { failed++; console.log('FAIL', error); try { console.log(execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'msedgewebview2' -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.CommandLine }; Get-ChildItem -Recurse -Filter DevToolsActivePort $env:LOCALAPPDATA | ForEach-Object { $_.FullName }"]).toString()); } catch {} await shot('99-failed'); }
finally {
  writeFileSync(join(shots, 'app.log'), output); console.log(output.split('\n').filter((l) => /discord|warn|error|panick/i.test(l)).slice(-25).join('\n'));
  execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f']); hands.stdin.end(); process.exit(failed ? 1 : 0);
}
