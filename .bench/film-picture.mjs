// A short film of the real Linux app: a channel goes into a window of its own, something is written there, it is pulled thin. node .bench/film-picture.mjs APP
import { spawn } from 'node:child_process';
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

  const move = async (from, to, steps = 18) => { for (let i = 1; i <= steps; i++) { sh('xdotool', 'mousemove', ...from.map((v, k) => `${Math.round(v + (to[k] - v) * i / steps)}`)); await sleep(22); } };
  const art = await at(room('art')), game = await at(room('game-night'));
  // Once before, so that it remembers the place beside the main window.
  hit(...game, '3'); await sleep(900); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(3000);
  await put('^#?game-night', 1190, 110, 390, 520); await sleep(1200);
  sh('wmctrl', '-i', '-c', await find('^#?game-night')); await sleep(1500);
  sh('xdotool', 'mousemove', ...art.map(String)); await sleep(500);
  const film = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'x11grab', '-framerate', '25', '-video_size', '1600x1000', '-i', process.env.DISPLAY, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', `${shots}/film-raw.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
  await sleep(1500);
  await move(art, game); await sleep(250); sh('xdotool', 'click', '3'); await sleep(900);
  const item = await app.run(`const one = [...document.querySelectorAll('[role=menuitem]')].find((one) => /^Open in a new window/.test(one.textContent.trim())), r = one.getBoundingClientRect(); return [40 + r.x + 60, 60 + 800 - innerHeight + r.y + r.height / 2]`);
  await move(game, item); await sleep(300); sh('xdotool', 'click', '1');
  const id = await find('^#?game-night'); await sleep(1800);
  const box = Object.fromEntries(sh('xdotool', 'getwindowgeometry', '--shell', id).split('\n').map((line) => line.split('=')).map(([k, v]) => [k, Number(v)]));
  const field = [box.X + 130, box.Y + box.HEIGHT - 62];
  await move(item, field); sh('xdotool', 'click', '1'); await sleep(400);
  sh('xdotool', 'type', '--delay', '55', 'I can play at nine'); await sleep(300); sh('xdotool', 'key', 'Return'); await sleep(1300);
  // By its header, as any window.
  const head = [box.X + 170, box.Y + 18]; await move(field, head); await sleep(250); sh('xdotool', 'mousedown', '1');
  await move(head, [head[0] - 200, head[1] + 110], 24); await sleep(250); await move([head[0] - 200, head[1] + 110], [head[0] - 6, head[1] + 30], 24); sh('xdotool', 'mouseup', '1'); await sleep(900);
  Object.assign(box, Object.fromEntries(sh('xdotool', 'getwindowgeometry', '--shell', id).split('\n').map((line) => line.split('=')).map(([k, v]) => [k, Number(v)])));
  const edge = [box.X + 1, box.Y + 260]; await move(field, edge);
  // And by its left edge, with the mouse.
  await sleep(250); sh('xdotool', 'mousedown', '1'); await move(edge, [edge[0] + box.WIDTH - 260, edge[1]], 30); sh('xdotool', 'mouseup', '1');
  await sleep(1800);
  film.stdin.write('q'); await new Promise((done) => film.on('exit', done));
  sh('import', '-window', 'root', `${shots}/film-end.png`); console.log('ok   filmed');
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; if (app) sh('import', '-window', 'root', `${shots}/note-failed.png`); }
await app?.stop(); await server.stop?.(); process.exit();
