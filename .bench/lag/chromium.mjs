// The lag, in Chromium with the processor slowed down. From frontend/: node ../.bench/lag/chromium.mjs [slow=4] [rounds=3] [profile]
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { keySums, frameSums, arrivalSums } from './sums.mjs';
import { fillRooms } from './seed.mjs';
import { explain } from './explain.mjs';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const { chromium } = await here('node_modules/playwright/index.mjs');
const { startEmpty, usedDevice } = await here('scripts/pictures/device.mjs'); const { fillWorld } = await here('scripts/pictures/world.mjs'); const { screensOf } = await here('scripts/pictures/screens.mjs');
const slow = Number(process.argv[2] ?? 4), rounds = Number(process.argv[3] ?? 3), profile = process.argv[4] === 'profile';
const out = `${process.cwd()}/test-results/lag`; mkdirSync(out, { recursive: true });
const meter = readFileSync(new URL('meter.js', import.meta.url), 'utf8');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const app = await startEmpty(chromium, process.cwd());
const results = {};
try {
  const world = await fillWorld(app); await fillRooms(world);
  // Their own page, when it was built: the numbers of thousands of loose files are not those people get.
  const context = await usedDevice(app, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }, { motion: true });
  const at = process.env.OWN_PAGE ? app.server.origin : undefined;
  const page = await app.tab(context, world.people.theo, at ? { at } : {}); page.setDefaultTimeout(30_000);
  page.on('pageerror', (error) => console.log('page error', error.message));
  await screensOf(page, world, 'theo').room('general');
  await page.evaluate(meter); await page.addInitScript(meter);
  const cdp = await context.newCDPSession(page);
  const field = { middle: page.locator('.main-content .composer__input').first(), side: page.locator('.right-panel .composer__input').first() };
  const list = { middle: page.locator('.main-content .messages').first(), side: page.locator('.right-panel .messages').first() };
  const measure = async (run) => { await page.evaluate(() => window.__lag.start()); await run(); return page.evaluate(() => window.__lag.stop()); };
  const older = async (which) => { await list[which].hover(); for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -900); await pause(60); } await pause(800); for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 3000); await pause(800); };
  const go = async (name, run) => { let seen; await traced(name, async () => { seen = await measure(run); }); return seen; };
  const keep = (state, what, sums) => { (results[`${state} | ${what}`] ??= []).push(sums); };
  const traced = async (name, run) => {
    if (!profile) return run();
    await page.evaluate(() => { window.__lagQuiet = true; });
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    const events = []; const got = (e) => events.push(...e.value); cdp.on('Tracing.dataCollected', got);
    await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.stack', ...(process.env.WHY ? ['disabled-by-default-devtools.timeline.invalidationTracking', 'devtools.timeline.invalidationTracking'] : [])] } });
    await cdp.send('Profiler.start'); await run(); const { profile: p } = await cdp.send('Profiler.stop');
    const ended = new Promise((done) => cdp.once('Tracing.tracingComplete', done)); await cdp.send('Tracing.end'); await ended; cdp.off('Tracing.dataCollected', got);
    explain(name, events, p);
  };
  const scenes = async (state, sides) => {
    for (const which of sides) {
      await field[which].click(); await field[which].fill('so '); await pause(1200);
      const typed = await go(`${state}-type-${which}`, async () => { for (const letter of 'the quick brown fox jumps over it all') { await page.keyboard.press(letter === ' ' ? 'Space' : letter); await pause(120); } });
      keep(state, `a key in the ${which}`, keySums(typed)); await field[which].fill('');  await pause(700);
      await list[which].hover(); await pause(300);
      const rolled = await go(`${state}-scroll-${which}`, async () => { for (const way of [-1, 1]) for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, way * 120); await pause(16); } await pause(200); });
      keep(state, `scrolling the ${which}`, frameSums(rolled));
      await pause(500);
      const came = await go(`${state}-message-${which}`, async () => { for (let i = 0; i < 6; i++) { await world.say('nora', which === 'middle' ? 'general' : 'game-night', `and another one ${i} ${Math.random()}`); await pause(450); } });
      keep(state, `a message comes into the ${which}`, arrivalSums(came, 6));
    }
    const edge = await page.locator('.resize-handle-right').boundingBox().catch(() => null);
    if (sides.includes('side') && edge) {
      const x = edge.x + edge.width / 2, y = edge.y + 300; await page.mouse.move(x, y); await page.mouse.down();
      const pulled = await go(`${state}-edge`, async () => { for (const way of [-1, 1]) for (let i = 0; i < 45; i++) { await page.mouse.move(x + (way < 0 ? -i * 4 : -180 + i * 4), y); await pause(16); } await pause(100); });
      await page.mouse.up(); keep(state, 'pulling the edge', frameSums(pulled));
    }
  };
  /** From a press on a channel in the list until its messages are drawn. Both rooms were open before. */
  const openings = async () => {
    const took = []; for (let i = 0; i < 4; i++) for (const name of ['game-night', 'general']) {
      took.push(await page.evaluate((id) => new Promise((done) => {
        const old = document.querySelector('.main-content .messages .message'), from = performance.now(); document.querySelector(`[data-channel-id="${id}"]`).click();
        const look = () => { if (old.isConnected || !document.querySelector('.main-content .messages .message')) return requestAnimationFrame(look); requestAnimationFrame(() => done(Math.round(performance.now() - from))); }; look();
      }), world.rooms[name])); await pause(900);
    }
    keep('alone', 'opening a channel', { median: [...took].sort((a, b) => a - b)[4], worst: Math.max(...took) });
  };
  // The floor: the same wheel and keys on a page that has nothing but 300 lines, some pictures and a field.
  const floor = async () => {
    const bare = await context.newPage(); await bare.goto('about:blank'); await bare.evaluate(() => { document.documentElement.innerHTML = `<body style="margin:0;font:15px/22px sans-serif;background:#161a1d;color:#ddd"><div id=list style="height:800px;overflow:auto">${Array.from({ length: 300 }, (_, i) => `<p>${i} the boss in the second cave has two lives now, and the music changes after the first one. I like it</p>${i % 8 === 5 ? '<div style="width:400px;height:240px;background:linear-gradient(45deg,#357,#a53)"></div>' : ''}`).join('')}</div><textarea id=field style="width:600px;height:40px"></textarea>`; });
    await bare.evaluate(meter); const slowed = await context.newCDPSession(bare); await slowed.send('Emulation.setCPUThrottlingRate', { rate: slow });
    const run = async (todo) => { await bare.evaluate(() => window.__lag.start()); await todo(); return bare.evaluate(() => window.__lag.stop()); };
    await bare.locator('#list').evaluate((one) => { one.scrollTop = 1e6; }); await bare.locator('#list').hover(); await pause(500);
    keep('an empty page', 'scrolling', frameSums(await run(async () => { for (const way of [-1, 1]) for (let i = 0; i < 60; i++) { await bare.mouse.wheel(0, way * 120); await pause(16); } await pause(200); })));
    await bare.locator('#field').click(); await pause(300);
    keep('an empty page', 'a key', keySums(await run(async () => { for (const letter of 'the quick brown fox jumps over it all') { await bare.keyboard.press(letter === ' ' ? 'Space' : letter); await pause(120); } })));
    await bare.close(); await page.bringToFront(); await pause(500);
  };
  const pressed = page.locator('[data-panel-id][aria-pressed="true"]').filter({ visible: true });
  const away = async () => { while (await pressed.count()) { await pressed.first().click(); await pause(300); } await pause(800); };
  const stub = page.locator(`[data-panel-id="channel:${world.rooms['game-night']}"]`).filter({ visible: true });
  const beside = async () => {
    if (await stub.count()) await stub.first().click();
    else { await page.locator(`[data-channel-id="${world.rooms['game-night']}"]`).first().click({ button: 'right' }); await page.getByRole('menuitem', { name: /beside the page|side panel/ }).first().click(); }
    await field.side.waitFor(); await pause(1500);
  };
  await away(); await older('middle');
  let filled = false;
  for (let round = 0; round < rounds; round++) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
    await scenes('alone', ['middle']);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await beside(); if (!filled) { await older('side'); filled = true; }
    if (round === 0) await page.screenshot({ path: `${out}/beside.png` });
    console.log('elements:', await page.evaluate(() => [document.querySelectorAll('*').length, document.querySelectorAll('.messages .message').length, document.querySelectorAll('.right-panel .messages .message').length]).then(String));
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
    await scenes('beside', ['middle', 'side']);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await away(); if (!profile) await floor().catch((error) => console.log('no floor:', error.message.split('\n')[0]));
    if (!profile) { await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow }); await openings().catch((error) => console.log('no openings:', error.message.split('\n')[0])); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); await screensOf(page, world, 'theo').room('general'); await older('middle'); }
  }
} catch (error) { console.error(error); await app.browser.contexts()[0]?.pages()[0]?.screenshot({ path: `${out}/failed.png` }).catch(() => {}); process.exitCode = 1; } finally {
  console.log(`\nprocessor slowed ${slow} times, ${rounds} rounds, middle one of them`);
  for (const [what, all] of Object.entries(results)) { const line = {}; for (const key of Object.keys(all[0])) line[key] = [...all.map((one) => one[key])].sort((a, b) => a - b)[all.length >> 1]; console.log(what.padEnd(46), JSON.stringify(line)); }
  writeFileSync(`${out}/numbers.json`, JSON.stringify(results, null, 1));
  await Promise.race([app.stop(), pause(5000)]); process.exit();
}
