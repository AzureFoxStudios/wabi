import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
const [electron, page, folder, shots] = process.argv.slice(2), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const told = { folder, downloads: folder, start: 'https://discord.com/app', version: '0.8.0' };
const p = spawn(electron, ['--ozone-platform=x11', '--remote-debugging-port=9333', '--remote-allow-origins=*', '--use-fake-device-for-media-stream', page, JSON.stringify(told)], { stdio: ['pipe', 'pipe', 'pipe'] });
let err = ''; const said = []; p.stdout.on('data', (d) => said.push(...String(d).split('\n').filter((l) => /gone|stopped|trouble/.test(l)))); p.stderr.on('data', (d) => { err += d; for (const l of String(d).split('\n')) if (/^(ASKS|CHECK)/.test(l)) console.log('      ', l.slice(0, 260)); }); p.stdin.write('{"show":true}\n');
const pages = async () => (await (await fetch('http://127.0.0.1:9333/json')).json()).filter((t) => t.type === 'page');
async function at(find) { for (let i = 0; i < 120; i++) { const t = await pages().then((a) => a.find(find), () => null); if (t) return t; await sleep(500); } throw new Error('no page ' + err.slice(-800)); }
async function ask(target, expression, userGesture, ms = 5000) {
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  const answer = await Promise.race([sleep(ms).then(() => 'WAITS for the person'), new Promise((r) => { ws.onmessage = (m) => { const d = JSON.parse(m.data); r(d.result?.result?.value ?? JSON.stringify(d.result?.exceptionDetails?.exception?.description ?? d)); }; ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, userGesture, awaitPromise: true, returnByValue: true } })); })]);
  ws.close(); return answer;
}
try {
  const discord = await at((t) => t.url.startsWith('https://discord.com')); await sleep(9000);
  const got = '.then(s=>{const r="GIVEN "+s.getTracks().map(t=>t.kind+" "+t.label+" "+JSON.stringify(t.getSettings().width??"")).join();s.getTracks().forEach(t=>t.stop());return r},e=>"no: "+e.name+" "+e.message)';
  const old = '{mandatory:{chromeMediaSource:"desktop"}}', oldScreen = '{mandatory:{chromeMediaSource:"desktop",chromeMediaSourceId:"screen:0:0"}}';
  // A cookie says whether the page ever held the picture, also when it is ended right after.
  for (const [what, want] of [['the old way to the screen', `{video:${old}}`], ['the same, naming the screen', `{video:${oldScreen}}`], ['the same with sound', `{audio:${old},video:${old}}`], ['only the sound', `{audio:${old}}`]]) {
    const t = await at((t) => t.url.startsWith('https://discord.com')); await ask(t, 'document.cookie="leak=no;max-age=900;path=/"');
    const got = await ask(t, `navigator.mediaDevices.getUserMedia(${want}).then(s=>{document.cookie="leak=YES;max-age=900;path=/";return "GIVEN"},e=>"no: "+e.name)`); await sleep(500);
    console.log(what.padEnd(30), got, '| helper said', said.splice(0).join(' ').trim() || 'nothing');
    p.stdin.write('{"go":"https://discord.com/login"}\n'); await sleep(7000); console.log('   did the page ever hold it?'.padEnd(30), (/leak=\w+/.exec(await ask(await at((t) => t.url.startsWith('https://discord.com')), 'document.cookie')) ?? ['unknown'])[0]);
  }
  { const w = execFileSync('bash', ['-c', 'xdotool search --class electron | tail -1; echo; xwininfo -root -tree | grep -i discord | head -3']).toString(); console.log('windows', w.trim().replace(/\s+/g, ' '));
    execFileSync('bash', ['-c', 'printf secret | xclip -selection clipboard -i > /dev/null 2>&1']); const read = 'navigator.clipboard.readText().then(t=>"GIVEN "+t,e=>"no: "+e.name)', there = () => at((t) => t.url.startsWith('https://discord.com'));
    await sleep(4000); console.log('focus', await ask(await there(), 'document.hasFocus()')); console.log('clipboard, nobody pressed', await ask(await there(), read));
    await ask(await there(), `window.__c="nothing";addEventListener("mouseup",()=>${read}.then(t=>{window.__c=t}));1`); execFileSync('bash', ['-c', 'xdotool search --onlyvisible --name "Discord" windowfocus; xdotool mousemove 500 690 click 1']); await sleep(1200); console.log('clipboard, after a press', await ask(await there(), 'window.__c')); await sleep(3500); console.log('clipboard, some time later', await ask(await there(), read)); }
  for (const [what, script, pressed] of [
        ['place', 'new Promise(r=>navigator.geolocation.getCurrentPosition(()=>r("GIVEN"),e=>r("no: "+e.message)))', 1],
    ['midi', 'navigator.requestMIDIAccess({sysex:true}).then(()=>"GIVEN",e=>"no: "+e.name)', 1],
    ['usb', 'navigator.usb.requestDevice({filters:[]}).then(()=>"GIVEN",e=>"no: "+e.name)', 1],
    ['serial', 'navigator.serial.requestPort().then(()=>"GIVEN",e=>"no: "+e.name)', 1],
    ['hid', 'navigator.hid.requestDevice({filters:[]}).then(d=>"GIVEN "+d.length,e=>"no: "+e.name)', 1],
    ['the list of screens', 'window.getScreenDetails?window.getScreenDetails().then(s=>"GIVEN "+s.screens.length,e=>"no: "+e.name):"not there"', 1],
    ['fonts', 'window.queryLocalFonts?window.queryLocalFonts().then(s=>"GIVEN "+s.length,e=>"no: "+e.name):"not there"', 1],
    ['sharing the screen', `navigator.mediaDevices.getDisplayMedia({video:true})${got}`, 1]
  ]) console.log(what.padEnd(30), await ask(await at((t) => t.url.startsWith('https://discord.com')), script, Boolean(pressed)));
  await sleep(500); console.log('pages open'.padEnd(30), (await pages()).map((t) => t.url.slice(0, 60)).join(' | '));
  execFileSync('import', ['-window', 'root', join(shots, `rights-${Date.now()}.png`)]);
  await sleep(300); const picker = (await pages()).find((t) => t.url.startsWith('file:'));
  if (picker) { // picks the first one with the keyboard, as a person can
    const w = execFileSync('bash', ['-c', 'xdotool search --name "What do you want to share" | tail -1']).toString().trim(); execFileSync('bash', ['-c', `xdotool windowfocus ${w}; sleep .4; xdotool key Escape`]); await sleep(1200);
    console.log('picker closed with Escape'.padEnd(30), (await pages()).some((t) => t.url.startsWith('file:')) ? 'STILL OPEN' : 'yes');
  }
  console.log('microphone'.padEnd(30), await ask(await at((t) => t.url.startsWith('https://discord.com')), `navigator.mediaDevices.getUserMedia({audio:true})${got}`, true)); execFileSync('import', ['-window', 'root', join(shots, `rights-mic-${Date.now()}.png`)]);
} catch (e) { console.log('FAIL', e.message); } finally { p.stdin.end(); await sleep(800); p.kill(); process.exit(0); }
