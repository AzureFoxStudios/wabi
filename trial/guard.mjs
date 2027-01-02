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

  if (!process.env.ONLY_D) {
  // E: windows from a timer, in the page and in a frame from elsewhere.
  said = []; await page.run('window.__t=setInterval(()=>window.open("https://example.com/page"),200);1'); await sleep(3000); say(!took('link').length, 'no window without a press, from the page', `${took('link').length} in 3 s`);
  press(); await sleep(1500); const one = took('link').length; say(one === 1, 'one window for one press', `${one}`);
  await page.run('clearInterval(window.__t);const f=document.createElement("iframe");f.style.cssText="position:fixed;left:0;top:200px;width:600px;height:400px";f.allow="fullscreen";f.src="data:text/html,"+encodeURIComponent("<body style=background:teal><script>setInterval(()=>window.open(\'https://example.com/frame\'),200);onclick=()=>document.documentElement.requestFullscreen().then(()=>parent.postMessage(\'full\',\'*\'),e=>parent.postMessage(\'no: \'+e,\'*\'))</"+"script>");window.__m=[];onmessage=e=>window.__m.push(e.data);document.body.append(f);1'); await sleep(1000); said = []; await sleep(10500); said = []; await sleep(3000);
  say(!took('link').length, 'no window without a press, from a frame', `${took('link').length} in 3 s`); press(); await sleep(1500); say(took('link').length <= 1, 'at most one after a press into the frame', `${took('link').length}`);
  const full = await page.run('JSON.stringify(window.__m)'); say(full.includes('full'), 'a video in a frame can fill the screen', `${full} ${JSON.stringify(took('full'))}`); tool('xdotool', 'key', 'Escape'); await sleep(800);
  // 9: the page sends itself elsewhere.
  await again(); await sleep(10500); said = []; for (let i = 0; i < 5; i++) { await page.run('location.href="https://example.com/away";1'); await sleep(400); } say(!took('link').length, 'no way out without a press', `${took('link').length} of 5`);
  press(); await sleep(100); await page.run('location.href="https://example.com/away";1'); await sleep(600); say(took('link').length === 1, 'and one after a press', `${took('link').length}`);
  // 10: a file nobody asked for.
  await again(); await sleep(31000); said = []; const file = '{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["hello"]));a.download="NAME";document.body.append(a);a.click()}1';
  await page.run(file.replace('NAME', 'unasked.txt')); await sleep(1500); say(!existsSync(join(told.downloads, 'unasked.txt')), 'no file without a press', readdirSync(told.downloads).join() || 'none there');
  press(); await page.run(file.replace('NAME', 'asked.txt')); await sleep(1500); say(existsSync(join(told.downloads, 'asked.txt')) && took('file').length === 1, 'a file after a press, and Wabi hears of it', JSON.stringify(took('file')));
  // C: somebody writes and sends with Enter while the page keeps asking for the microphone.
  await again(); press(); await page.run('window.__a=[];window.__t=setInterval(()=>navigator.mediaDevices.getUserMedia({audio:true}).then(()=>window.__a.push("yes"),e=>window.__a.push(e.name)),2000);1');
  let seen = 0; for (let i = 0; i < 24; i++) { tool('xdotool', 'type', '--delay', 60, 'so yes'); tool('xdotool', 'key', 'Return'); await sleep(300); if (windows().length > 1) { seen++; if (seen === 1) shot('writing'); } } say(!yesses().includes('audio'), 'writing with Enter is no yes', `kept: ${yesses()}, question seen ${seen} times, page heard ${await page.run('JSON.stringify(window.__a)')}`);
  await page.run('clearInterval(window.__t);1'); for (const w of windows().filter((id) => id !== discord)) { tool('xdotool', 'windowfocus', w); tool('xdotool', 'key', 'Escape'); await sleep(500); }
  const ask = () => page.run('window.__m="waits";navigator.mediaDevices.getUserMedia({audio:true}).then(s=>{s.getTracks().forEach(t=>t.stop());window.__m="yes"},e=>{window.__m=e.name});1');
  if (!yesses().includes('audio')) {
    press(); await ask(); let q = await question(); if (q) { const [x, y, w] = spot(q); tool('xdotool', 'mousemove', Math.round(x + w * .25), y + 78, 'click', 1); await sleep(250); } say(q && !yesses().includes('audio'), 'a press that lands on it at once is no yes', yesses());
    await sleep(900); shot('question'); tool('xdotool', 'windowfocus', q); tool('xdotool', 'key', 'Escape'); await sleep(700); say(!(await question(300)) && (await page.run('window.__m')) === 'NotAllowedError', 'Escape closes it', await page.run('window.__m'));
    await ask(); q = await question(1500); say(!q, '"Not now" holds until the next press', q ? 'asked again' : await page.run('window.__m'));
    press(); await ask(); q = await question(); await sleep(1000); tool('xdotool', 'windowfocus', q); tool('xdotool', 'key', 'Return'); await sleep(500); const early = yesses().includes('audio'); tool('xdotool', 'key', 'Tab'); await sleep(150); shot('tab'); tool('xdotool', 'key', 'Return'); await sleep(900);
    say(!early && yesses().includes('audio'), 'Tab and Enter reach "Allow"', `after Enter alone: ${early}, then kept ${yesses()}, page: ${await page.run('window.__m')}`);
  }
  // 4: a server that asks for a personal certificate. One lies in the desktop's store.
  let who = 'nobody came'; const server = createServer({ key: readFileSync('cert/s.key'), cert: readFileSync('cert/s.crt'), requestCert: true, rejectUnauthorized: false }, (q, a) => { who = q.socket.getPeerCertificate()?.subject?.CN ?? 'no certificate'; a.setHeader('access-control-allow-origin', '*'); a.end('x'); }).listen(8443); await sleep(300);
  await page.run('fetch("https://localhost:8443/").then(r=>r.status,e=>String(e))'); await sleep(500); say(who === 'no certificate', 'no personal certificate goes out', who); server.close();
  }
  // D: many frames of Discord's own address, all asking the old way at once. They come from here, not from Discord.
  const rounds = Number(process.env.ROUNDS ?? 100); err = ''; said = []; let stood = 0;
  const asks = '<script>for(let n=0;n<2;n++)navigator.mediaDevices.getUserMedia({video:{mandatory:{chromeMediaSource:"desktop"}}}).then(()=>{document.cookie="leak=YES;max-age=900;path=/"},()=>{})</'+'script>';
  for (let i = 0; i < rounds && !ended; i++) {
    await again(); page.ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.method === 'Fetch.requestPaused') page.send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/html' }], body: Buffer.from(asks).toString('base64') }); });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://discord.com/made-up*' }] }); said = [];
    await page.run('for(let i=0;i<50;i++){const f=document.createElement("iframe");f.allow="camera;microphone;display-capture";f.src="/made-up?"+i;document.body.append(f);if(i%3==0)setTimeout(()=>f.remove(),20*i)}1', false, 1500); await sleep(1200); if (took('trouble').length) stood++;
  }
  const count = (word) => err.split('\n').filter((l) => l.includes(word)).length; said = []; if (!ended) await again().catch(() => {});
  say(!ended && stood > rounds * .9 && count('KILL 0.') === 0, 'the page is ended, and nothing else', `${rounds} rounds, page ended in ${stood}, kills ${count('KILL ')}, of number 0: ${count('KILL 0.')}, threw ${count('KILL THREW')}, held a picture: ${ended ? '?' : await page.run('/leak=YES/.test(document.cookie)').catch(() => '?')}, helper alive ${!ended}`);
} catch (error) { failed++; console.log('FAIL', error, err.slice(-500)); try { shot('failed'); } catch {} }
console.log(name, failed ? `${failed} FAILED` : 'all good'); p.stdin.end(); await sleep(1000); process.exit(0);
