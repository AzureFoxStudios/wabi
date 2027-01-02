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
  const t0 = Date.now(); await tile(); await sleep(300); await shot('03-opening');
  await until(async () => (await news()).ready, 'Discord is there', 90000); console.log('ready after', Date.now() - t0, 'ms'); await sleep(8000); await shot('04-discord');
  const port = readFileSync(join(local, 'discord', 'EBWebView', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(), targets = async () => (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const wire = async (t) => { const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; }); let n = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); open.get(d.id)?.(d); }; return (method, params = {}, ms = 5000) => new Promise((r) => { const id = ++n; open.set(id, r); setTimeout(() => r({ late: true }), ms); ws.send(JSON.stringify({ id, method, params })); }); };
  const evaluate = async (to, expression, userGesture = false) => { const d = await to('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }); return d.late ? 'WAITS' : d.result?.result?.value ?? JSON.stringify(d.result?.exceptionDetails?.exception?.description ?? d); };
  const main = await wire((await targets()).find((t) => t.type === 'page' && t.url.startsWith('https://discord.com'))); await main('Page.enable'); await main('Page.setBypassCSP', { enabled: true }); await main('Page.reload'); await sleep(9000);
  const names = 'navigator.mediaDevices.enumerateDevices().then(l=>JSON.stringify(l.map(d=>d.kind+":"+(d.label||"(no name)"))))', may = 'navigator.permissions.query({name:"microphone"}).then(p=>p.state)';
  const want = (k) => `window.__m="open";navigator.mediaDevices.getUserMedia(${k}).then(s=>{window.__s=s;window.__m="GIVEN"},e=>{window.__m="no: "+e.name});1`, stop = 'window.__s?.getTracks().forEach(t=>t.stop());1';
  const audio = '{audio:true}', video = '{video:true}', both = '{audio:true,video:true}';
  const file = () => { try { return readFileSync(join(local, 'discord', 'allowed.json'), 'utf8'); } catch { return 'none'; } };
  const button = async (label) => { const r = await until(() => wabi(`(()=>{const b=[...document.querySelectorAll(".discord-asks button")].find(b=>b.textContent.trim()===${JSON.stringify(label)});const r=b?.getBoundingClientRect();return r&&[r.left+r.width/2,r.top+r.height/2]})()`), 'the button ' + label, 8000); await sleep(900); const dense = await wabi('devicePixelRatio'); await hand('at', Math.round(r[0] * dense), Math.round(r[1] * dense)); await sleep(150); await press(); await sleep(700); };
  let top = main; const got = () => evaluate(top, 'window.__m'), asks = async () => (await news()).asks;
  const ask = async (k, gesture = true) => { await evaluate(top, want(k), gesture); await sleep(1500); return [await asks(), await got()].join(' / '); };
  console.log('news', JSON.stringify(await news()), 'state', await evaluate(top, may), 'names', await evaluate(top, names), 'file', file());
  let r = await ask(audio); await shot('20-asks'); say(r === 'audio / open', 'Wabi asks for the microphone', r);
  await evaluate(top, 'window.__p=0;addEventListener("click",()=>window.__p++,true);1'); await at(120, 800); await press(); say((await evaluate(top, 'window.__p')) === 1, 'presses still reach Discord while it is open', String(await evaluate(top, 'window.__p')));
  await button('Not now'); r = [await asks(), await got()].join(' / '); say(r === ' / no: NotAllowedError', 'Not now is a no', r); await shot('21-not-now');
  r = await ask(audio); say(r === ' / no: NotAllowedError', 'asked again at once it stays no', r);
  { // A press in Discord right after the no, like somebody who wants it after all.
    await evaluate(top, `addEventListener("click",()=>{${want(audio)}},{once:true});1`); await at(120, 800); await press(); await sleep(900); r = [await asks(), await got()].join(' / '); say(r === 'audio / open', 'a new press right after the no asks at once', r); if (r === 'audio / open') await button('Not now');
    r = await ask(audio); say(r === ' / no: NotAllowedError', 'and that no holds again', r); }
  for (let i = 2; i <= 5; i++) { await sleep(6000); r = await ask(audio); say(r === 'audio / open', `a later try asks again (${i})`, r); if (r !== 'audio / open') break; await button('Not now'); }
  await sleep(6000); r = await ask(audio, false); say(r === ' / no: NotAllowedError', 'by itself it does not ask again so soon', r);
  await sleep(6000); r = await ask(both); await shot('22-both'); console.log('both at once', r); await button('Allow'); console.log('after the first', await asks(), await got()); await shot('23-then-the-camera'); await button('Allow').catch((e) => console.log(String(e))); await sleep(1500);
  r = [await asks(), await got()].join(' / '); say(r === ' / GIVEN', 'both allowed', r); console.log('file', file(), 'news', JSON.stringify(await news()), 'state', await evaluate(top, may), 'names', await evaluate(top, names)); await evaluate(top, stop);
  await hand('keys', 'z'); const wire2 = async () => { const p = readFileSync(join(local, 'discord', 'EBWebView', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); return (await fetch(`http://127.0.0.1:${p}/json`)).json(); };
  const again = async () => { const w = await wire(await until(async () => (await wire2()).find((t) => t.type === 'page' && t.url.startsWith('https://discord.com')), 'the page')); await w('Page.enable'); await w('Page.setBypassCSP', { enabled: true }); await w('Page.reload'); await sleep(9000); return w; };
  const frameIn = async () => { await evaluate(top, '(()=>{const f=document.createElement("iframe");f.style.cssText="position:fixed;left:100px;top:300px;width:400px;height:200px;z-index:2147483647;background:white";f.allow="microphone; camera";f.src="https://example.com/";document.body.append(f);return 1})()'); await sleep(5000); return wire((await wire2()).find((t) => t.type === 'iframe' && t.url.startsWith('https://example.com'))); };
  const inFrame = async (what) => { const f = await frameIn(); const g = await evaluate(f, 'navigator.mediaDevices.getUserMedia({audio:true}).then(()=>"GIVEN",e=>"no: "+e.name)', true); say(g === 'no: NotAllowedError', 'a frame gets none ' + what, g); };
  await inFrame('after the yes'); r = await ask(audio); say(r === ' / GIVEN', 'and Discord still has it, without a question', r); await evaluate(top, stop);
  await invoke('discord_close'); await sleep(4000); await tile(); await sleep(700); if (!(await stage())) await tile(); await until(async () => (await news()).ready, 'Discord once more', 90000); await sleep(6000); top = await again();
  console.log('after closing: news', JSON.stringify(await news())); await inFrame('after closing and opening'); r = await ask(both); say(r === ' / GIVEN', 'the yes is kept', r);
  // Taken back in the middle of a call that would rather not go.
  await evaluate(top, 'addEventListener("beforeunload",e=>{e.preventDefault();e.returnValue="stay"});1'); await at(120, 800); await press(); const t1 = Date.now(); await invoke('discord_take_back'); await sleep(300); await shot('24-taken-back'); await until(async () => (await news()).ready, 'Discord after taking back', 60000); console.log('there again after', Date.now() - t1, 'ms', JSON.stringify(await news()), 'file', file(), await hand('memory')); await sleep(6000); await shot('25-after-taking-back'); top = await again();
  r = await ask(audio); say(r === 'audio / open', 'after taking it back it asks', r); await invoke('discord_take_back'); await sleep(800); say((await asks()) === null, 'taking back ends an open question too'); await until(async () => (await news()).ready, 'Discord again', 60000); await sleep(5000); top = await again();
  { // The keyboard after a yes, with no no before it.
    await evaluate(top, 'document.activeElement?.blur();window.__k="";addEventListener("keydown",e=>window.__k+=e.key,true);1'); await at(120, 800); await press(); await ask(audio); await button('Allow'); await hand('keys', 'q'); await sleep(500); say((await evaluate(top, 'window.__k')) === 'q', 'after Allow the keyboard is in Discord', await evaluate(top, 'window.__k')); await evaluate(top, stop);
    // The file only lets itself be read.
    const path = join(local, 'discord', 'allowed.json'); execFileSync('attrib', ['+R', path]); await invoke('discord_take_back'); await sleep(500); await until(async () => (await news()).ready, 'Discord after that', 60000); console.log('a file that only lets itself be read:', file(), JSON.stringify(await news())); await sleep(5000); top = await again(); r = await ask(audio); say(r === 'audio / open' && !file().includes('audio'), 'taken back although the file could not be written', r); await button('Allow'); await evaluate(top, stop); console.log('file', file()); await invoke('discord_take_back'); await sleep(500); await until(async () => (await news()).ready, 'and again', 60000);
    // A yes that WebView2 kept for an older version. The clipboard shows that it believes what is put into its file.
    await sleep(3000); await invoke('discord_close'); await sleep(5000); const prefs = join(local, 'discord', 'EBWebView', 'Default', 'Preferences'), all = JSON.parse(readFileSync(prefs, 'utf8')), one = { last_modified: '13411000000000000', setting: 1 }, ex = ((all.profile ??= {}).content_settings ??= {}).exceptions ??= {};
    for (const kind of ['media_stream_mic', 'media_stream_camera', 'clipboard']) ex[kind] = { ...ex[kind], 'https://discord.com:443,*': one }; writeFileSync(prefs, JSON.stringify(all));
    await tile(); await sleep(700); if (!(await stage())) await tile(); await until(async () => (await news()).ready, 'Discord with the old profile', 90000); await sleep(3000); top = await wire(await until(async () => (await wire2()).find((t) => t.type === 'page' && t.url.startsWith('https://discord.com')), 'the page')); await top('Page.enable'); await top('Page.setBypassCSP', { enabled: true });
    console.log('control, the clipboard from the file:', await evaluate(top, 'navigator.permissions.query({name:"clipboard-read"}).then(p=>p.state)'), 'microphone', await evaluate(top, may)); r = await ask(audio); say(r === 'audio / open', 'a yes from an older version does not count, Wabi asks', r); await button('Not now'); top = await again(); await inFrame('with an old profile'); }
  // Wabi in front when it asks.
  await tile(); await sleep(1000); r = await ask(video); await shot('26-asks-over-wabi'); say(r === 'video / open', 'it asks over Wabi too', r); await button('Allow'); r = await got(); say(r === 'GIVEN', 'and the camera is there', r); await evaluate(top, stop); await tile(); await sleep(1500);
  // Pop out.
  const out = (url = 'https://discord.com/popout') => `window.__w=window.open(${JSON.stringify(url)},"DISCORD_CALL","popup,width=620,height=420");`;
  await evaluate(top, out()); await sleep(3000); say((await evaluate(top, 'String(window.__w)')) === 'null', 'no window without a press', await evaluate(top, 'String(window.__w)'));
  const pop = async () => { await evaluate(top, `window.__gone=0;addEventListener("mouseup",()=>{${out()};const w=window.__w;if(w)setTimeout(()=>{w.addEventListener("pagehide",()=>window.__gone++);w.document.body.innerHTML="<h1 style='color:white;background:#313338'>the call</h1>"},2500)},{once:true});1`); await at(120, 800); await press(); await sleep(5000); };
  await pop(); await shot('27-popped'); console.log('popped', await evaluate(top, 'JSON.stringify([String(window.__w?.location),window.__w?.innerWidth,window.__w?.innerHeight,window.__w?.document.body.textContent.slice(0,40),window.__w?.closed])'));
  say((await hand('who')) === 'Discord', 'the window is in front', await hand('who'));
  await hand('keys', '%{F4}'); await sleep(1500); console.log('closed: opener sees', await evaluate(top, 'JSON.stringify([window.__w.closed,window.__gone])')); await shot('28-popped-closed'); say((await evaluate(top, 'window.__w.closed')) === true, 'closing it ends it, and Discord knows');
  await hand('front'); await pop(); await evaluate(top, 'window.__w.close();1'); await sleep(1500); say((await hand('find', 'Discord')) === '0', 'Discord can close it by itself'); await hand('find', 'Wabi Discord trial');
  await pop(); const inside = (await wire2()).filter((t) => t.type === 'page').map((t) => t.url); console.log('pages', JSON.stringify(inside)); const pw = await wire((await wire2()).find((t) => t.type === 'page' && t.url.includes('/popout'))); await evaluate(pw, 'document.documentElement.requestFullscreen().then(()=>1,e=>String(e))', true); await sleep(2000); await shot('29-popped-full'); console.log('full', await evaluate(pw, 'innerWidth+"x"+innerHeight+" of "+screen.width+"x"+screen.height')); await evaluate(pw, 'document.exitFullscreen().then(()=>1)'); await sleep(1500); await shot('30-popped-back'); console.log('back', await evaluate(pw, 'innerWidth+"x"+innerHeight'));
  await evaluate(pw, 'location.href="https://example.com/";1', true); await sleep(4000); console.log('a way out of it', JSON.stringify((await wire2()).filter((t) => t.type === 'page').map((t) => t.url)));
  await invoke('discord_close'); await sleep(3000); say((await hand('find', 'Discord')) === '0', 'it goes with Discord'); await shot('31-end'); await hand('find', 'Wabi Discord trial');
} catch (error) { failed++; console.log('FAIL', error); try { console.log(execFileSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'msedgewebview2' -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.CommandLine }; Get-ChildItem -Recurse -Filter DevToolsActivePort $env:LOCALAPPDATA | ForEach-Object { $_.FullName }"]).toString()); } catch {} await shot('99-failed'); }
finally {
  writeFileSync(join(shots, 'app.log'), output); console.log(output.split('\n').filter((l) => /discord|warn|error|panick/i.test(l)).slice(-25).join('\n'));
  execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f']); hands.stdin.end(); process.exit(failed ? 1 : 0);
}
