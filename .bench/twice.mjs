// Two clicks on the title bar: the main window against a panel's. node .bench/twice.mjs APP
import { startApp, sh, sleep, shots } from './lab.mjs';
const app = await startApp(process.argv[2], { extraEnv: { GDK_BACKEND: 'x11' } });
const find = (name) => app.until(() => { const found = sh('xdotool', 'search', '--onlyvisible', '--name', name); return /^\d+/.test(found) && found.split('\n').at(-1); }, name, 10_000);
const box = (id) => Object.fromEntries(sh('xdotool', 'getwindowgeometry', '--shell', id).split('\n').map((line) => line.split('=')).map(([k, v]) => [k, Number(v)]));
try {
  await app.menu(); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(2500);
  for (const [what, name, x, y, size] of [['main', '^Wabi', 400, 18, [1000, 700]], ['panel', '^#?general', 160, 18, [460, 620]]]) {
    const id = await find(name); sh('xdotool', 'windowactivate', id); await sleep(500);
    await app.run(`const w = arguments[0] === 'main' ? window : window.__panel.page; window.__presses ??= {}; window.__presses[arguments[0]] = []; for (const type of ['mousedown', 'mouseup']) w.document.addEventListener(type, (event) => window.__presses[arguments[0]].push(type.slice(5) + event.detail), true)`, what).catch((error) => console.log(error.message));
    for (const delay of [60, 90, 150, 250, 350]) {
      sh('xdotool', 'windowsize', id, ...size.map(String)); sh('xdotool', 'windowmove', id, '120', '90'); await sleep(1200);
      const before = box(id); await app.run('window.__presses[arguments[0]].length = 0', what);
      sh('xdotool', 'mousemove', `${before.X + x}`, `${before.Y + y}`); await sleep(500); sh('xdotool', 'click', '--repeat', '2', '--delay', `${delay}`, '1'); await sleep(1500);
      const after = box(id); console.log('ok  ', what, delay, `${before.WIDTH}x${before.HEIGHT} -> ${after.WIDTH}x${after.HEIGHT}`, (await app.run('return window.__presses[arguments[0]].join(" ")', what)));
      if (after.WIDTH > 1500) { sh('wmctrl', '-i', '-r', id, '-b', 'remove,maximized_vert,maximized_horz'); await sleep(900); }
      // Let go of whatever it still holds.
      sh('xdotool', 'key', 'Escape'); await sleep(300);
    }
  }
} catch (error) { console.error('FAIL', error.message); sh('import', '-window', 'root', `${shots}/failure.png`); }
await app.stop();
