// What the time goes into, by taking things away. From frontend/: node ../.bench/lag/dig.mjs <webkit|chromium>
import { mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { frameSums } from './sums.mjs';
import { fillRooms } from './seed.mjs';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const engines = await here('node_modules/playwright/index.mjs');
const { startEmpty, usedDevice } = await here('scripts/pictures/device.mjs'); const { fillWorld } = await here('scripts/pictures/world.mjs'); const { screensOf } = await here('scripts/pictures/screens.mjs');
const name = process.argv[2] ?? 'chromium', slow = name === 'chromium' ? 4 : 1;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const meter = readFileSync(new URL('meter.js', import.meta.url), 'utf8');
mkdirSync('test-results/lag', { recursive: true });
const engine = name === 'chromium' ? engines.chromium : { launch: async (o) => { const browser = await engines.webkit.launch({ ...o, args: [] }); const made = browser.newContext.bind(browser); browser.newContext = ({ permissions, ...rest } = {}) => made(rest); return browser; } };
const app = await startEmpty(engine, process.cwd());
try {
  const world = await fillWorld(app); await fillRooms(world);
  const context = await usedDevice(app, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }, { motion: true });
  const page = await app.tab(context, world.people.theo, process.env.OWN_PAGE ? { at: app.server.origin } : {}); page.setDefaultTimeout(60_000);
  page.on('pageerror', (error) => console.log('page error', error.message));
  await screensOf(page, world, 'theo').room('general'); await page.evaluate(meter);
  const list = { middle: page.locator('.main-content .messages').first(), side: page.locator('.right-panel .messages').first() };
  const older = async (which) => { await list[which].hover(); for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -900); await pause(60); } await pause(800); for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 3000); await pause(800); };
  const pressed = page.locator('[data-panel-id][aria-pressed="true"]').filter({ visible: true });
  while (await pressed.count()) { await pressed.first().click(); await pause(300); }
  await older('middle');
  const stub = page.locator(`[data-panel-id="channel:${world.rooms['game-night']}"]`).filter({ visible: true });
  if (await stub.count()) await stub.first().click();
  else { await page.locator(`[data-channel-id="${world.rooms['game-night']}"]`).first().click({ button: 'right' }); await page.getByRole('menuitem', { name: /beside the page|side panel/ }).first().click(); }
  await page.locator('.right-panel .composer__input').first().waitFor(); await pause(1500); await older('side');
  console.log('elements', String(await page.evaluate(() => [document.querySelectorAll('*').length, ...[...document.querySelectorAll('.messages')].map((one) => one.querySelectorAll('.message').length)])));
  const cdp = name === 'chromium' ? await context.newCDPSession(page) : null;
  const measure = async (run) => { await page.evaluate(() => window.__lag.start()); await run(); return page.evaluate(() => window.__lag.stop()); };
  const roll = async (which) => { await list[which].hover(); await pause(300); return frameSums(await measure(async () => { for (const way of [-1, 1]) for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, way * 120); await pause(16); } await pause(200); })); };
  const pull = async () => { const edge = await page.locator('.resize-handle-right').boundingBox(); const x = edge.x + edge.width / 2, y = edge.y + 300; await page.mouse.move(x, y); await page.mouse.down(); const seen = frameSums(await measure(async () => { for (const way of [-1, 1]) for (let i = 0; i < 20; i++) { await page.mouse.move(x + (way < 0 ? -i * 6 : -120 + i * 6), y); await pause(16); } await pause(100); })); await page.mouse.up(); await pause(400); return seen; };
  // One step of the edge, done at once: styles and places of everything, without drawing. The middle one of five.
  const step = () => page.evaluate(() => { const shell = document.querySelector('.app-container'), was = shell.style.getPropertyValue('--w-dock-w'), all = [], wide = []; const w = parseFloat(was) || 400; for (let i = 1; i <= 6; i++) { const t = performance.now(); shell.style.setProperty('--w-dock-w', `${w + i * 7}px`); getComputedStyle(shell).paddingRight; const styled = performance.now(); document.body.offsetHeight; for (const one of document.querySelectorAll('.messages')) one.scrollHeight; wide.push(document.querySelector('.main-content .messages').clientWidth); all.push([styled - t, performance.now() - styled]); } shell.style.setProperty('--w-dock-w', was); document.body.offsetHeight; const mid = (k) => all.map((one) => one[k]).sort((a, b) => a - b)[3].toFixed(1); return `style ${mid(0)} places ${mid(1)} (${wide})`; });
  const ways = {
    'as it is': '',
    'no lists': '.messages > * { display: none !important }',
    'no containers': '* { container-type: normal !important }',
    'no keys': '.messages .message-actions { display: none !important }',
    'keys aside': '.messages .message-actions { content-visibility: auto }',
    'rows aside': '.messages .message { content-visibility: auto; contain-intrinsic-size: auto 60px }',
    'rows aside, sized before': '.messages .message { contain-intrinsic-size: auto 60px } .resizing .messages .message { content-visibility: auto }',
    'as it is again': '',
  };
  const set = (css) => page.evaluate((css) => { let one = document.getElementById('dig'); if (!one) { one = document.createElement('style'); one.id = 'dig'; document.head.append(one); } one.textContent = css; }, css);
  if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
  const pick = ({ work, work95, median, p95, worst, over33, frames }) => JSON.stringify({ work, work95, median, p95, worst, over33, frames });
  for (const [what, css] of Object.entries(ways)) {
    await set(css); await pause(700);
    console.log(what.padEnd(30), 'step', await step()); console.log(' '.repeat(30), 'pull', pick(await pull()));
    if (!/list|no content/.test(what)) console.log(' '.repeat(30), 'roll', pick(await roll('middle')));
  }
  await set('');
  if (cdp) { // Rules that make the browser style more than the row under the pointer.
    const rows = list.middle.locator('.message.continuation').filter({ visible: true });
    const count = async () => {
      let total = 0; const got = (e) => { for (const one of e.value) if (one.name === 'UpdateLayoutTree') total += one.args?.elementCount ?? 0; };
      cdp.on('Tracing.dataCollected', got); await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline'] } });
      for (let i = 0; i < 4; i++) { await page.mouse.move(spots[i % 2][0], spots[i % 2][1]); await pause(60); }
      const ended = new Promise((done) => cdp.once('Tracing.tracingComplete', done)); await cdp.send('Tracing.end'); await ended; cdp.off('Tracing.dataCollected', got); return total;
    };
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    const at = await list.middle.boundingBox(), spots = [[at.x + at.width / 2, at.y + 200], [at.x + at.width / 2, at.y + 420]];
    console.log('spots', String(spots), 'rows', await rows.count());
    console.log('hover: all rules', await count());
    const total = await page.evaluate(() => {
      const found = []; const look = (owner) => { for (let i = owner.cssRules.length - 1; i >= 0; i--) { const rule = owner.cssRules[i]; if (rule.selectorText?.includes(':hover')) { found.push(rule.cssText); owner.deleteRule(i); } else if (rule.cssRules?.length && (!rule.media || matchMedia(rule.media.mediaText).matches)) look(rule); } };
      for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) try { look(sheet); } catch {}
      window.__hover = found; return found.length;
    });
    const only = (from, to) => page.evaluate(([from, to]) => { let one = document.getElementById('dig'); one.textContent = window.__hover.slice(from, to).join('\n'); }, [from, to]);
    await only(0, 0); await pause(300); const floor = await count(); console.log('hover rules', total, 'none of them', floor);
    const halve = async (from, to) => { await only(from, to); await pause(120); const n = await count(); if (n <= floor + 24) return; if (to - from === 1) { console.log('  costs', n, await page.evaluate((i) => window.__hover[i].slice(0, 200), from)); return; } const mid = (from + to) >> 1; await halve(from, mid); await halve(mid, to); };
    await halve(0, total);
  }
} catch (error) { console.error(error); await app.browser.contexts()[0]?.pages()[0]?.screenshot({ path: `test-results/lag/dig-failed.png` }).catch(() => {}); process.exitCode = 1; } finally { await Promise.race([app.stop(), pause(5000)]); process.exit(); }
