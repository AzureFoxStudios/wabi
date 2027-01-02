// What Discord's page gets from the helper without a press or a yes. One program: the real helper, the real Electron, a real mouse and keyboard.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
const [electron, helper, folder, shots, name] = process.argv.slice(2), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const told = { folder, downloads: join(folder, 'dl'), start: 'https://discord.com/robots.txt' };
execFileSync('mkdir', ['-p', told.downloads]);
const p = spawn(electron, ['--ozone-platform=x11', '--remote-debugging-port=9333', '--remote-allow-origins=*', '--use-fake-device-for-media-stream', '--ignore-certificate-errors', helper, JSON.stringify(told)], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
let said = [], err = '', ended = false; p.on('exit', (c, s) => { ended = true; console.log('      the helper ended', c, s); }); let rest = ''; p.stdout.on('data', (d) => { const l = (rest + d).split('\n'); rest = l.pop(); for (const x of l) try { said.push(JSON.parse(x)); } catch {} }); p.stderr.on('data', (d) => { err += d; });
p.stdin.write('{"show":true}\n');
let failed = 0; const say = (ok, what, more = '') => { console.log(ok ? 'ok  ' : 'FAIL', what, more); if (!ok) failed++; };
const list = async () => (await (await fetch('http://127.0.0.1:9333/json')).json());
const find = async (test, ms = 30000) => { const end = Date.now() + ms; for (;;) { const t = await list().then((a) => a.find(test), () => null); if (t) return t; if (Date.now() > end) throw new Error('no such page ' + err.slice(-300)); await sleep(100); } };
async function line(target) { const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; }); let n = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); open.get(d.id)?.(d); open.delete(d.id); }; const send = (method, params = {}, ms = 8000) => new Promise((r) => { const id = ++n; open.set(id, r); setTimeout(() => r({ late: true }), ms); ws.send(JSON.stringify({ id, method, params })); }); const run = async (expression, userGesture = false, ms) => { const d = await send('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }, ms); return d.late ? 'WAITS' : d.result?.result?.value ?? JSON.stringify(d.result?.exceptionDetails?.exception?.description ?? d); }; return { run, send, ws }; }
const isPage = (t) => t.type === 'page' && t.url.startsWith('https://discord.com');
const tool = (...a) => execFileSync(a[0], a.slice(1).map(String), { timeout: 20000 }).toString().trim();
const shot = (what) => tool('import', '-window', 'root', join(shots, `${name}-${what}.png`));
const windows = () => tool('bash', '-c', 'xprop -root _NET_CLIENT_LIST | grep -o "0x[0-9a-f]*"; true').split('\n').filter(Boolean);
const spot = (id) => { const t = tool('xwininfo', '-id', id), n = (k) => Number(t.match(new RegExp(k + ':\\s+(-?\\d+)'))[1]); return [n('Absolute upper-left X'), n('Absolute upper-left Y'), n('Width'), n('Height')]; };
const yesses = () => { try { return readFileSync(join(folder, 'allowed.json'), 'utf8'); } catch { return 'nothing'; } };
const took = (key) => said.filter((s) => key in s);
try {
  await find(isPage); await sleep(1500); const discord = windows()[0], [X, Y, W, H] = spot(discord);
  const press = (dx = 300, dy = 400) => tool('xdotool', 'mousemove', X + dx, Y + dy, 'sleep', 0.05, 'mousedown', 1, 'sleep', 0.05, 'mouseup', 1);
  let page = await line(await find(isPage)); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true });
  const again = async () => { p.stdin.write('{"go":"https://discord.com/robots.txt"}\n'); await sleep(1800); page = await line(await find(isPage)); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true }); };
  const question = async (ms = 4000) => { for (let i = 0; i < ms / 50; i++) { const w = windows().find((id) => id !== discord); if (w) return w; await sleep(50); } return null; };

  // What comes with a yes, how it is taken back, and "Pop out".
  const names = 'navigator.mediaDevices.enumerateDevices().then(l=>JSON.stringify(l.map(d=>d.label)))', told = async () => JSON.parse(await page.run(names));
  const mic = (k = 'audio') => page.run(`window.__m="waits";navigator.mediaDevices.getUserMedia({${k}:true}).then(s=>{window.__s=s;window.__m="yes"},e=>{window.__m=e.name});1`), yes = async () => { const q = await question(); if (!q) return false; await sleep(1000); const [x, y, w] = spot(q); tool('xdotool', 'mousemove', Math.round(x + w * .25), y + 78, 'click', 1); await sleep(1200); return true; };
  let n = await told(); say(n.length > 1 && n.every((l) => !l), 'no names of devices before a yes', JSON.stringify(n)); say(took('allowed').at(-1)?.allowed === false, 'Wabi knows there is none', JSON.stringify(took('allowed')));
  const may = await page.run('navigator.permissions.query({name:"microphone"}).then(p=>p.state)'); console.log('      Discord asks whether it may ask:', may);
  press(); await mic(); say(await yes() && (await page.run('window.__m')) === 'yes', 'the first call in an empty folder gets the microphone', await page.run('window.__m')); n = await told(); say(n.filter(Boolean).length > 0, 'the names come with it', JSON.stringify(n)); say(took('allowed').at(-1)?.allowed === true, 'Wabi knows it');
  const label = n.find(Boolean); say(!n.some((l) => /video|camera|fake_device_/i.test(l)), 'but not the cameras', JSON.stringify(n)); press(); await mic('video'); await yes(); n = await told(); say((await page.run('window.__m')) === 'yes' && n.every(Boolean), 'after the camera all of them', JSON.stringify(n));
  // Taken back in the middle of it, by a page that would rather not leave.
  await page.run('window.__old=1;addEventListener("beforeunload",e=>{e.preventDefault();e.returnValue="x"});1'); press(); p.stdin.write('{"forget":true}\n'); await sleep(3000); page = await line(await find(isPage)); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true });
  say((await page.run('typeof window.__old')) === 'undefined', 'taken back: Discord loads again, so nothing stays open'); say(!/audio|video/.test(yesses()) && took('allowed').at(-1)?.allowed === false, 'and the yes is gone', yesses()); n = await told(); say(n.every((l) => !l), 'the names too', JSON.stringify(n));
  press(); await mic(); say(Boolean(await question()), 'the next call asks'); shot('asks-again'); await yes();
  // Taken back while the question is still open.
  { const forget = async () => { p.stdin.write('{"forget":true}\n'); await sleep(3000); page = await line(await find(isPage)); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true }); }, others = () => windows().filter((w) => w !== discord).length;
    await forget(); press(); await mic(); say(Boolean(await question()), 'it asks'); await forget(); say(others() === 0, 'taken back while it asks: the question goes', `${others()} open`); await yes(); say(!/audio/.test(yesses()), 'and nobody can say yes to it any more', yesses());
    press(); await mic(); say(await yes() && (await page.run('window.__m')) === 'yes', 'the next call asks afresh and gets it', await page.run('window.__m'));
    press(); await forget(); press(); await mic(); await question(); await page.run('location.reload();1'); await sleep(2500); say(others() === 0, 'a page that loads again takes its question along', `${others()} open`); page = await line(await find(isPage)); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true }); if (others()) await yes();
    // The file can't be written: first it only lets itself be read, then it is a folder.
    for (const [what, lock, free] of [['only lets itself be read', ['chmod', '444'], ['rm', '-f']], ['is in the way', ['bash', '-c', 'rm -f "$0"; mkdir "$0"; touch "$0/x"'], ['rm', '-rf']]]) { const file = join(folder, 'allowed.json'); press(); await mic(); await yes(); say((await page.run('window.__m')) === 'yes', 'in a call again'); tool(...lock, file); await page.run('window.__old=1;1'); said = []; await forget(); say((await page.run('typeof window.__old')) === 'undefined', `the file ${what}: Discord loads again all the same`); say(!/audio/.test(yesses()) && took('allowed').at(-1)?.allowed === false, 'and no yes is left', `${yesses()} ${JSON.stringify(said.filter((s) => 'unkept' in s))}`); tool(...free, file); }
    press(); await mic(); await yes(); }
  // The clipboard: a press of the mouse, not a key.
  tool('bash', '-c', 'printf secret | xclip -selection clipboard -i > /dev/null 2>&1'); await sleep(3500); const read = 'navigator.clipboard.readText().then(t=>"GIVEN "+t,e=>"no: "+e.name)'; tool('xdotool', 'mousemove', X + 300, Y + 400); tool('xdotool', 'type', 'abc'); tool('xdotool', 'key', 'Return'); let got = await page.run(read); say(got.startsWith('no'), 'writing opens no clipboard', got); press(); got = await page.run(read); say(got === 'GIVEN secret', '"Paste" with the mouse does', got);
  await page.run('document.body.innerHTML="<textarea id=t style=position:fixed;left:0;top:200px;width:700px;height:400px></textarea>";1'); press(); tool('xdotool', 'key', 'ctrl+v'); await sleep(400); got = await page.run('document.getElementById("t").value'); say(got === 'secret', 'Ctrl+V works as before', got);
  // "Pop out".
  p.stdin.write('{"go":"https://discord.com/login"}\n'); await sleep(9000); page = await line(await find((t) => t.type === 'page' && t.url.includes('/login'))); await page.send('Page.enable'); await page.send('Page.setBypassCSP', { enabled: true });
  const before = windows().length; await sleep(10500); await page.run('window.__w=window.open("/popout","call","width=480,height=320");1'); await sleep(1500); say(windows().length === before, 'no window pops out without a press'); said = [];
  press(); await page.run('window.__w=window.open("https://discord.com/popout","call","width=480,height=320");window.__w?1:0'); await sleep(2500); const out = windows().filter((w) => w !== discord); say(out.length === 1 && !took('link').length, '"Pop out" opens a small window', `${out.map((w) => spot(w).join()).join(' | ')} ${JSON.stringify(took('link'))}`);
  await page.run('try{window.__w.document.body.innerHTML="<h1 style=color:white>the call</h1><button id=b style=position:fixed;left:20px;top:100px;width:200px;height:80px>x</button>";window.__w.document.getElementById("b").onclick=()=>{window.__hit=1};1}catch(e){String(e)}'); await sleep(400); shot('pop-out');
  if (out[0]) { const [x, y] = spot(out[0]); tool('xdotool', 'mousemove', x + 100, y + 140, 'click', 1); await sleep(500); say((await page.run('window.__hit')) === 1, 'Discord fills it, and a press in it arrives'); said = []; await page.run('window.__w.eval("setTimeout(()=>{open(\\"https://example.com/a\\");open(\\"https://example.com/b\\")},100)");1'); await sleep(1200); say(took('link').length === 1 && windows().length === before + 1, 'from there links go out like from Discord', JSON.stringify(took('link'))); }
  press(); await sleep(300); say((await page.run('window.__w.closed')) === false, 'it stays while Discord is used'); await again(); await sleep(500); say(windows().length === before, 'it goes when Discord loads again', `${windows().length} of ${before}`);
} catch (error) { failed++; console.log('FAIL', error, err.slice(-500)); try { shot('failed'); } catch {} }
console.log(name, failed ? `${failed} FAILED` : 'all good'); p.stdin.end(); await sleep(1000); process.exit(0);
