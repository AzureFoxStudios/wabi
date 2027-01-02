// Does a panel's window open again as large and where it was? again.mjs APP
import { startApp, sh, sleep } from './lab.mjs';
const wayland = process.env.SCREEN === 'wayland';
const app = await startApp(process.argv[2], { extraEnv: wayland ? {} : { GDK_BACKEND: 'x11' } });
const say = (what, value) => console.log(`${what.padEnd(46)} ${value}`);
const find = () => app.until(() => { const found = sh('xdotool', 'search', '--onlyvisible', '--name', '^#?general'); return /^\d+/.test(found) && found.split('\n').at(-1); }, 'the X11 window');
const where = (id) => { const o = sh('xwininfo', '-id', id); const n = (w) => o.match(new RegExp(`${w}:\\s+(-?\\d+)`))?.[1]; return `${n('Width')}x${n('Height')} at ${n('Absolute upper-left X')},${n('Absolute upper-left Y')}`; };
const page = async () => `${await app.run('return `${innerWidth}x${innerHeight}`')}`;
const close = async (handle) => { await app.show(handle); if (wayland) await app.press('.detached__head button', 'beside'); else sh('wmctrl', '-i', '-c', await find()); await app.until(async () => !(await app.handles()).includes(handle), 'closed'); await app.show(app.main); await sleep(700); };
try {
  let handle = await app.openWindow(); await sleep(1200); say('page at first', await page());
  if (!wayland) for (const [x, y, w, h] of [[700, 200, 300, 500], [20, 30, 260, 420], [1500, 850, 400, 500]]) {
    sh('wmctrl', '-i', '-r', await find(), '-e', `0,${x},${y},${w},${h}`); await sleep(1500);
    const before = where(await find()); await close(handle);
    handle = await app.openWindow(); await sleep(1500); const after = where(await find());
    say(`moved to ${x},${y}`, before); say('  opened again', `${after}${after === before ? '  the same' : ''}`);
    await close(handle); handle = await app.openWindow(); await sleep(1500); say('  and again', where(await find()));
  } else {
    await close(handle); handle = await app.openWindow(); await sleep(1500); say('opened again', await page());
  }
  say('kept', await (await app.show(app.main), app.run('return localStorage.getItem("wabi.panelWindows.v1")')));
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; sh('import', '-window', 'root', '/tmp/shots/failure.png'); console.error(app.log.slice(-2000)); }
await app.stop();
