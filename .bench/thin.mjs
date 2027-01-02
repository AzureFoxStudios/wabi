// Why does a panel's window not get thinner? One reading per suspect. thin.mjs APP
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { startApp, sh, shots, sleep } from './lab.mjs';
const wayland = process.env.SCREEN === 'wayland';
const app = await startApp(process.argv[2], { extraEnv: wayland ? {} : { GDK_BACKEND: 'x11' } });
const screen = (name) => sh('bash', '-c', wayland ? `python3 .bench/shot.py '${join(shots, name)}.png'` : `import -window root '${join(shots, name)}.png'`);
const kwin = (body) => { // ask KWin itself, through a script of its own
  const mark = `mark${Date.now()}`; const file = `/tmp/${mark}.js`;
  execFileSync('bash', ['-c', `cat > ${file}`], { input: `const all = workspace.clientList ? workspace.clientList() : workspace.windowList(); const w = all.find((c) => /general/.test(c.caption)); ${body}; callDBus('org.panel.Lab', '/', 'org.panel.Lab', 'Say', JSON.stringify(out));` });
  const before = sh('bash', '-c', 'wc -l < /tmp/kwin-says || echo 0');
  const id = sh('bash', '-c', `gdbus call --session --dest org.kde.KWin --object-path /Scripting --method org.kde.kwin.Scripting.loadScript ${file} ${mark} | grep -o '[0-9]\\+' | head -1`);
  for (const path of [`/Scripting/Script${id}`, `/${id}`]) sh('gdbus', 'call', '--session', '--dest', 'org.kde.KWin', '--object-path', path, '--method', 'org.kde.kwin.Script.run');
  for (let i = 0; i < 20; i++) { if (sh('bash', '-c', 'wc -l < /tmp/kwin-says || echo 0') !== before) return sh('tail', '-1', '/tmp/kwin-says'); sh('sleep', '.2'); }
  return 'no answer';
};
const say = (what, value) => console.log(`${what.padEnd(46)} ${value}`);
const page = async () => JSON.stringify(await app.run('return { inner: innerWidth + "x" + innerHeight, needs: document.documentElement.scrollWidth, screenX, screenY, dpr: devicePixelRatio }'));
try {
  await app.openWindow();
  await sleep(1500);
  say('page at first', await page());
  await app.picture('1-page-first'); screen('1-screen-first');
  if (wayland) {
    const look = 'const out = w ? { frame: [w.frameGeometry.x, w.frameGeometry.y, w.frameGeometry.width, w.frameGeometry.height], client: [w.clientGeometry ? w.clientGeometry.width : 0, w.clientGeometry ? w.clientGeometry.height : 0], min: [w.minSize ? w.minSize.width : 0, w.minSize ? w.minSize.height : 0], noBorder: w.noBorder, resizeable: w.resizeable } : all.map((c) => c.caption)';
    say('KWin says', kwin(look));
    kwin(`w.frameGeometry = { x: 50, y: 50, width: 100, height: 100 }; const out = 1`); await sleep(1200);
    say('KWin after asking for 100x100', kwin(look)); say('page after', await page()); await app.picture('2-page-smallest'); screen('2-screen-smallest');
  } else {
    const id = await app.until(() => { const found = sh('xdotool', 'search', '--onlyvisible', '--name', '^#?general'); return /^\d+/.test(found) && found.split('\n').at(-1); }, 'the X11 window');
    say('window manager', sh('bash', '-c', 'wmctrl -m | head -1'));
    say('hints', sh('bash', '-c', `xprop -id ${id} WM_NORMAL_HINTS _NET_FRAME_EXTENTS _GTK_FRAME_EXTENTS _MOTIF_WM_HINTS | tr -s '\\n\\t ' ' '`));
    // xwininfo: with Mint's window manager xdotool counts the frame twice.
    const size = () => { const o = sh('xwininfo', '-id', id); const n = (w) => o.match(new RegExp(`${w}:\\s+(-?\\d+)`))?.[1]; return { X: n('Absolute upper-left X'), Y: n('Absolute upper-left Y'), WIDTH: n('Width'), HEIGHT: n('Height') }; };
    const text = () => { const s = size(); return `${s.WIDTH}x${s.HEIGHT} at ${s.X},${s.Y}`; };
    say('at first', text());
    const reset = async () => { sh('wmctrl', '-i', '-r', id, '-e', '0,200,60,800,600'); await sleep(900); };
    for (const [edge, px, py, dx, dy] of [['right', 1, 0.5, -700, 0], ['left', 0, 0.5, 700, 0], ['bottom', 0.5, 1, 0, -560], ['bottom right', 1, 1, -700, -560]]) {
      await reset(); const s = size(); const line = [];
      for (const out of [-3, 0, 1, 2, 3, 5, 8, 10, 14]) { // how far outside the page's edge one can grab
        await reset(); const b = size();
        const x = px === 1 ? +b.X + +b.WIDTH + out : px === 0 ? +b.X - 1 - out : +b.X + Math.round(b.WIDTH * px);
        const y = py === 1 ? +b.Y + +b.HEIGHT + out : +b.Y + Math.round(b.HEIGHT * py);
        sh('xdotool', 'mousemove', String(x), String(y)); await sleep(120); sh('xdotool', 'mousedown', '1'); await sleep(120);
        for (let i = 1; i <= 14; i++) { sh('xdotool', 'mousemove', String(Math.round(x + dx * i / 14)), String(Math.round(y + dy * i / 14))); await sleep(25); }
        sh('xdotool', 'mouseup', '1'); await sleep(500);
        const a = size(); line.push(`${out}px out: ${a.WIDTH}x${a.HEIGHT}`);
        if (a.WIDTH !== b.WIDTH || a.HEIGHT !== b.HEIGHT) { if (edge === 'bottom right') { say('page at the smallest', await page()); await app.picture('2-page-smallest'); screen('2-screen-smallest'); } }
      }
      say(`mouse, ${edge} edge`, line.join('; '));
    }
    await reset(); sh('wmctrl', '-i', '-r', id, '-e', '0,200,60,100,100'); await sleep(900); say('asked for 100x100 by wmctrl', text()); say('page then', await page());
    await reset(); sh('xdotool', 'windowsize', id, '100', '100'); await sleep(900); say('asked for 100x100 by the client', text());
    await reset(); sh('xdotool', 'windowactivate', '--sync', id); if (process.env.SCREEN === 'kwin_x11') kwin('workspace.activeClient = w; workspace.slotWindowResize(); const out = 1'); else sh('xdotool', 'key', 'alt+F8'); await sleep(600); sh('xdotool', 'key', 'Right'); for (let i = 0; i < 70; i++) sh('xdotool', 'key', 'Left'); sh('xdotool', 'key', 'Return'); await sleep(900); say('by the keyboard, Alt+F8 and arrows', text()); screen('3-screen-keyboard');
  }
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; screen('failure'); console.error(app.log.slice(-3000)); }
await app.stop();
