// Somebody reads further up in a long room while the edge of the side is pulled: where is the line afterwards? From frontend/: node ../.bench/lag/place.mjs chromium|webkit
import { pathToFileURL } from 'node:url';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const engines = await here('node_modules/playwright/index.mjs'); const { startApp } = await here('scripts/signed-in-page.mjs'); const { personOnline } = await here('scripts/history-pages.mjs');
const app = await startApp(engines[process.argv[2]]);
try {
  const mira = await app.api.register('mira'), nora = await app.api.register('nora');
  const make = async (name) => { const { body } = await app.api('/channels', { token: mira.token, body: { name, channel_type: 'text' } }); await app.api(`/channels/${body.id}/join`, { token: nora.token, body: {} }); return body.id; };
  const middle = await make('harbour'), side = await make('workshop'), other = await personOnline(app.server.origin, nora, 'nora');
  for (let i = 0; i < 100; i++) await other.say(middle, `line ${i}, ${'and a few more words that wrap in another way when the room gets narrower '.repeat(1 + i % 4)}`);
  for (let i = 0; i < 20; i++) await other.say(side, `beside ${i}`);
  const device = await app.device({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }), page = await app.tab(device, mira), row = (id) => page.locator(`[data-channel-id="${id}"]`).first();
  await row(middle).click(); await row(side).click({ button: 'right' }); await page.getByRole('menuitem', { name: /beside the page/i }).click();
  await page.locator('.right-panel .messages .message', { hasText: 'beside 19' }).waitFor(); await page.waitForTimeout(1200);
  const edge = async () => { const box = await page.locator('.resize-handle-right').boundingBox(); return [box.x + box.width / 2, box.y + 300]; };
  const at = () => page.evaluate(() => { const list = document.querySelector('.main-content .messages'), top = list.getBoundingClientRect().top, row = window.__reads; return { top: Math.round(row.getBoundingClientRect().top - top), width: list.clientWidth, scrolled: Math.round(list.scrollTop), held: Boolean(document.querySelector('.chat-stack').style.width) }; });
  for (const busy of [false, true]) {
    await page.evaluate(() => { const list = document.querySelector('.main-content .messages'); list.scrollTop = list.scrollHeight / 2; }); await page.waitForTimeout(900);
    await page.evaluate(() => { const list = document.querySelector('.main-content .messages'), top = list.getBoundingClientRect().top; window.__reads = [...list.querySelectorAll('.message')].find((row) => row.getBoundingClientRect().top >= top); });
    if (busy) await page.evaluate(() => { const work = () => { const from = performance.now(); while (performance.now() - from < 45); window.__busy = requestAnimationFrame(work); }; work(); });
    const before = await at(), [x, y] = await edge(); await page.mouse.move(x, y); await page.mouse.down();
    for (let i = 1; i <= 25; i++) { await page.mouse.move(x - i * 10, y); await page.waitForTimeout(30); }
    const on = await at(); await page.waitForTimeout(900); const rested = await at();
    for (let i = 25; i >= 0; i--) { await page.mouse.move(x - i * 10, y); await page.waitForTimeout(30); }
    await page.mouse.up(); await page.waitForTimeout(900); const back = await at();
    if (busy) await page.evaluate(() => cancelAnimationFrame(window.__busy));
    console.log(`${process.argv[2]} ${busy ? 'slow' : 'quick'}: before ${JSON.stringify(before)} on the way ${JSON.stringify(on)} rested ${JSON.stringify(rested)} back ${JSON.stringify(back)}`);
  }
  other.socket.close();
} finally { await app.stop(); } process.exit();
