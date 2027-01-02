// The lag, in the real Linux app (WebKitGTK), with a real pointer and keyboard on a screen of its own.
// From frontend/: node ../.bench/lag/app.mjs <wabi-desktop> [rounds=3]. Nothing slows the processor here: work times four is in the last columns.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startApp as realApp, sh, sleep } from '../lab.mjs';
import { keySums, frameSums, arrivalSums } from './sums.mjs';
import { fillRooms } from './seed.mjs';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const { chromium } = await here('node_modules/playwright/index.mjs');
const { emptyServer } = await here('scripts/disposable-server.mjs'); const { apiOf } = await here('scripts/signed-in-page.mjs'); const { fillWorld } = await here('scripts/pictures/world.mjs');
const [binary, rounds = 3] = process.argv.slice(2);
const out = `${process.cwd()}/test-results/lag-app`; mkdirSync(out, { recursive: true });
const meter = readFileSync(new URL('meter.js', import.meta.url), 'utf8');
const server = await emptyServer({ env: { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' } });
const browser = await chromium.launch(); const results = {}; let app;
try {
  const world = await fillWorld({ api: apiOf(server.origin), server, browser }); await fillRooms(world); await browser.close();
  app = await realApp(binary, { join: { address: server.origin, name: world.people.theo.name, password: 'Local-fixture-only-3200!' } });
  const X = (...words) => execFileSync('xdotool', words.map(String), { encoding: 'utf8' }).trim();
  const id = X('search', '--onlyvisible', '--name', 'Wabi').split('\n').at(-1);
  X('windowsize', id, 1440, 900); X('windowmove', id, 0, 0); await sleep(1500);
  const origin = Object.fromEntries(X('getwindowgeometry', '--shell', id).split('\n').map((l) => l.split('=')));
  // Without the height of a title bar: the page is at the bottom of its window.
  const bar = await app.run('return [innerWidth, innerHeight, devicePixelRatio, document.querySelectorAll("*").length]'); console.log('window', JSON.stringify(origin), 'page', String(bar));
  const top = Number(origin.Y) + Number(origin.HEIGHT) - bar[1];
  const spot = async (selector, x = .5, y = .5) => { const box = await app.until(() => app.run('const r = document.querySelector(arguments[0])?.getBoundingClientRect(); return r?.height ? [r.x, r.y, r.width, r.height] : null', selector), selector); return [Math.round(Number(origin.X) + box[0] + box[2] * x), Math.round(top + box[1] + box[3] * y)]; };
  const sel = { middle: { field: '.main-content .composer__input', list: '.main-content .messages' }, side: { field: '.right-panel .composer__input', list: '.right-panel .messages' } };
  const room = (name) => `[data-channel-id="${world.rooms[name]}"]`;
  await app.until(() => app.run('return Boolean(document.querySelector(arguments[0]))', room('game-night')), 'the rooms');
  await app.run('document.querySelector(arguments[0]).click()', room('general')); await sleep(2500);
  await app.run(meter);
  const measure = async (run) => { await app.run('window.__lag.start()'); await run(); return app.run('return window.__lag.stop()'); };
  const keep = (state, what, sums) => { (results[`${state} | ${what}`] ??= []).push(sums); };
  const older = async (which) => { X('mousemove', ...(await spot(sel[which].list))); for (let i = 0; i < 12; i++) { X('click', '--repeat', 40, '--delay', 12, 4); await sleep(500); } for (let i = 0; i < 8; i++) X('click', '--repeat', 120, '--delay', 4, 5); await sleep(1200); };
  const scenes = async (state, sides) => {
    for (const which of sides) {
      X('mousemove', ...(await spot(sel[which].field, .3)), 'click', 1); await sleep(300); X('type', 'so '); await sleep(1200);
      const typed = await measure(async () => { X('type', '--delay', 120, 'the quick brown fox jumps over it all'); await sleep(200); });
      keep(state, `a key in the ${which}`, keySums(typed)); X('key', 'ctrl+a', 'BackSpace'); await sleep(700);
      X('mousemove', ...(await spot(sel[which].list))); await sleep(300);
      const rolled = await measure(async () => { X('click', '--repeat', 60, '--delay', 16, 4); X('click', '--repeat', 60, '--delay', 16, 5); await sleep(200); });
      keep(state, `scrolling the ${which}`, frameSums(rolled)); await sleep(500);
      const came = await measure(async () => { for (let i = 0; i < 6; i++) { await world.say('nora', which === 'middle' ? 'general' : 'game-night', `and another one ${i} ${Math.random()}`); await sleep(450); } });
      keep(state, `a message comes into the ${which}`, arrivalSums(came, 6));
    }
    if (sides.includes('side')) {
      const [x, y] = await spot('.resize-handle-right', .5, .4); X('mousemove', x, y, 'mousedown', 1);
      const moves = []; for (const way of [-1, 1]) for (let i = 0; i < 45; i++) moves.push('mousemove', x + (way < 0 ? -i * 4 : -180 + i * 4), y, 'sleep', .016);
      keep(state, 'pulling the edge', frameSums(await measure(async () => { X(...moves); await sleep(100); }))); X('mouseup', 1); await sleep(400);
    }
  };
  const stub = `[data-panel-id="channel:${world.rooms['game-night']}"]`;
  const away = async () => { await app.until(() => app.run('const one = [...document.querySelectorAll(\'[data-panel-id][aria-pressed="true"]\')].find((one) => one.offsetParent); one?.click(); return !one'), 'no panel'); await sleep(800); };
  const beside = async () => {
    if (!(await app.run('const one = document.querySelector(arguments[0]); one?.click(); return Boolean(one)', stub))) {
      await app.run('const room = document.querySelector(arguments[0]), r = room.getBoundingClientRect(); room.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 30, clientY: r.y + 8 }))', room('game-night'));
      await app.press('[role=menuitem]', 'beside the page|side panel');
    }
    await spot(sel.side.field); await sleep(2000);
  };
  await away();
  await older('middle'); let filled = false;
  for (let round = 0; round < Number(rounds); round++) {
    await scenes('alone', ['middle']); await beside();
    if (!filled) { await older('side'); filled = true; await app.picture('lag-beside'); }
    console.log('elements:', String(await app.run('return [document.querySelectorAll("*").length, document.querySelectorAll(".messages .message").length, document.querySelectorAll(".right-panel .messages .message").length]')));
    await scenes('beside', ['middle', 'side']); await away();
  }
} catch (error) { console.error(error); await app?.picture('lag-failed').catch(() => {}); process.exitCode = 1; } finally {
  console.log(`\nthe real Linux app, processor as it is, ${rounds} rounds, middle one of them`);
  for (const [what, all] of Object.entries(results)) { const line = {}; for (const key of Object.keys(all[0])) line[key] = [...all.map((one) => one[key])].sort((a, b) => a - b)[all.length >> 1]; console.log(what.padEnd(46), JSON.stringify(line)); }
  writeFileSync(`${out}/numbers.json`, JSON.stringify(results, null, 1));
  await app?.stop(); await server.stop(); process.exit();
}
