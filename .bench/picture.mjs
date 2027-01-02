// The picture for the change note: the real Linux app with two channels in windows of their own. From frontend/: node ../.bench/picture.mjs APP
import { pathToFileURL } from 'node:url';
import { startApp as realApp, sh, shots, sleep } from './lab.mjs';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const { chromium } = await here('node_modules/playwright/index.mjs');
const { emptyServer } = await here('scripts/disposable-server.mjs'); const { apiOf } = await here('scripts/signed-in-page.mjs'); const { fillWorld } = await here('scripts/pictures/world.mjs');
const server = await emptyServer({ env: { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' } });
const browser = await chromium.launch(); let app;
try {
  const world = await fillWorld({ api: apiOf(server.origin), server, browser }); await browser.close();
  sh('xsetroot', '-solid', '#39434f');
  app = await realApp(process.argv[2], { extraEnv: { GDK_BACKEND: 'x11' }, join: { address: server.origin, name: world.people.theo.name, password: 'Local-fixture-only-3200!' } });
  const find = (name) => app.until(() => { const found = sh('xdotool', 'search', '--onlyvisible', '--name', name); return /^\d+/.test(found) && found.split('\n').at(-1); }, name, 10_000);
  const put = async (name, ...box) => { sh('wmctrl', '-i', '-r', await find(name), '-e', `0,${box.join(',')}`); await sleep(900); };
  const room = (name) => `[data-channel-id="${world.rooms[name]}"]`;
  await app.until(() => app.run('return Boolean(document.querySelector(arguments[0]))', room('art')), 'the rooms');
  await put('Wabi', 40, 60, 1180, 780);
  await app.run('document.querySelector(arguments[0]).click()', room('art')); await sleep(5000);
  const open = async (name, ...box) => {
    await app.run('const room = document.querySelector(arguments[0]), r = room.getBoundingClientRect(); room.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 30, clientY: r.y + 8 }))', room(name));
    await app.press('[role=menuitem]', '^Open in a new window'); await sleep(4000); await put(`^#?${name}`, ...box);
  };
  await open('game-night', 1130, 120, 400, 520); await open('general', 1030, 560, 340, 380); await sleep(2500);
  sh('xdotool', 'mousemove', '1590', '990'); await sleep(900);
  sh('import', '-window', 'root', `${shots}/note.png`); console.log('ok   taken');
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; if (app) sh('import', '-window', 'root', `${shots}/note-failed.png`); }
await app?.stop(); await server.stop?.(); process.exit();
