// The same pages in each engine on the same machine: processor, memory and frames while scrolling. bun engines.mjs SHOTS
import { spawn, execFileSync } from 'node:child_process'; import { readdirSync, readFileSync } from 'node:fs';
const shots = process.argv[2], sleep = (ms) => new Promise((r) => setTimeout(r, ms)), x = (...a) => execFileSync('xdotool', a.map(String));
const PAGES = { signin: 'https://discord.com/login', long: 'https://discord.com/terms', servers: 'https://discord.com/servers' };
const webkit = async (js) => (await fetch('http://127.0.0.1:9333', { method: 'POST', body: js })).text();
async function chrome(js) {
  const page = (await (await fetch('http://127.0.0.1:9222/json')).json()).find((p) => p.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r, n) => { ws.onopen = r; ws.onerror = n; });
  const got = new Promise((r) => { ws.onmessage = (m) => r(JSON.parse(m.data)); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: js } })); const a = await got; ws.close(); return String(a.result?.result?.value ?? JSON.stringify(a));
}
const base = ['--no-sandbox', '--remote-debugging-port=9222'];
const ENGINES = {
  webkit: [(u) => ['python3', ['trial/engine-webkit.py', u]], webkit],
  electron: [(u) => ['electron/electron', [...base, 'trial/electron', u]], chrome],
  cef: [(u) => ['cef/Release/cefclient', [...base, `--url=${u}`, '--hide-controls', '--use-alloy-style', '--initial-show-state=normal', '--cache-path=/tmp/cefcache']], chrome],
};
function tree(root) {
  const all = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).flatMap((pid) => { try { const t = readFileSync(`/proc/${pid}/stat`, 'utf8'), f = t.slice(t.lastIndexOf(')') + 2).split(' '); return [{ pid: +pid, ppid: +f[1], ticks: +f[11] + +f[12], name: t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')) }]; } catch { return []; } });
  const inside = new Set([root]); for (let n = -1; n !== inside.size;) { n = inside.size; for (const p of all) if (inside.has(p.ppid) || (/^WebKit/.test(p.name))) inside.add(p.pid); }
  return all.filter((p) => inside.has(p.pid));
}
const ticks = (r) => tree(r).reduce((n, p) => n + p.ticks, 0);
const mem = (r) => tree(r).reduce((n, p) => { try { return n + +/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p.pid}/smaps_rollup`, 'utf8'))[1] / 1024; } catch { return n; } }, 0);
const COUNT = 'window.__f=[];(function t(n){window.__f.push(n);requestAnimationFrame(t)})(performance.now());1';
const READ = '(()=>{const f=window.__f,d=f.slice(1).map((v,i)=>v-f[i]).sort((a,b)=>a-b);return JSON.stringify({frames:f.length,fps:+(1000*(f.length-1)/(f.at(-1)-f[0])).toFixed(1),p95:Math.round(d[Math.floor(d.length*.95)]),worst:Math.round(d.at(-1)),over50:d.filter(v=>v>50).length})})()';
for (const [name, url] of Object.entries(PAGES)) for (const [engine, [how, ask]] of Object.entries(ENGINES)) {
  const [cmd, args] = how(url); let log = ''; const t0 = Date.now();
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d)); p.on('error', (e) => (log += e));
  try {
    let ready = 0; for (let i = 0; i < 200 && !ready; i++) { await sleep(200); ready = (await ask('document.readyState+" "+location.href').catch(() => '')).startsWith('complete https') ? Date.now() - t0 : 0; }
    await sleep(15000); const a = ticks(p.pid); await sleep(8000); const idle = (ticks(p.pid) - a) / 8; const memory = Math.round(mem(p.pid));
    execFileSync('import', ['-window', 'root', `${shots}/${name}-${engine}.png`]);
    x('mousemove', 700, 450); await ask(COUNT); const b = ticks(p.pid), s0 = Date.now(); let n = 0;
    while (Date.now() - s0 < 10000) { x('click', n++ % 200 < 100 ? 5 : 4); await sleep(25); }
    const scroll = (ticks(p.pid) - b) / ((Date.now() - s0) / 1000);
    console.log(`RESULT ${name} ${engine} ready ${ready} ms | still: ${idle.toFixed(0)}% cpu, ${memory} MB | scrolling: ${scroll.toFixed(0)}% cpu ${await ask(READ)} | at ${await ask('Math.round(scrollY)+" of "+document.documentElement.scrollHeight')}`);
    if (name === 'signin') console.log('UA', engine, await ask('navigator.userAgent'), 'mp4:', await ask('document.createElement("video").canPlayType("video/mp4; codecs=\\"avc1.42E01E, mp4a.40.2\\"")'), 'voice:', await ask('typeof RTCPeerConnection+" "+typeof navigator.mediaDevices?.getDisplayMedia'));
  } catch (e) { console.log('RESULT', name, engine, 'FAILED', e.message, log.slice(-1500)); }
  const all = tree(p.pid); for (const q of all) try { process.kill(q.pid, 'SIGKILL'); } catch {} await sleep(1500);
}
