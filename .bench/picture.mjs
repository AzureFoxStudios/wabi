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
  await put('Wabi', 40, 60, 1140, 800);
  const hit = (x, y, button = '1') => { sh('xdotool', 'mousemove', `${x}`, `${y}`); sh('xdotool', 'click', button); };
  /** With a real mouse: the page is at the bottom of its window. */
  const at = (selector) => app.run('const r = document.querySelector(arguments[0]).getBoundingClientRect(); return [40 + r.x + Math.min(40, r.width / 2), 60 + 800 - innerHeight + r.y + r.height / 2]', selector);
  hit(...await at(room('art'))); await sleep(2500);

  const open = async (name, ...box) => {
    hit(...await at(room(name)), '3'); await sleep(900);
    await app.press('[role=menuitem]', '^Open in a new window'); await sleep(4000); await put(`^#?${name}`, ...box);
  };
  await open('game-night', 1120, 110, 400, 420); await open('general', 1200, 500, 340, 440); for (const name of ['^#?game-night', '^#?general']) { sh('wmctrl', '-i', '-a', await find(name)); await sleep(700); } await sleep(2500);
  sh('xdotool', 'mousemove', '1590', '990'); await sleep(900);
  sh('import', '-window', 'root', `${shots}/note.png`); console.log('ok   taken');
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; if (app) sh('import', '-window', 'root', `${shots}/note-failed.png`); }
await app?.stop(); await server.stop?.(); process.exit();
