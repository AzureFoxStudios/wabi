// The chat, a private chat, People, notes and the planner in a window of their own, in small sizes. Run from frontend/: node ../.bench/narrow.mjs
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const at = (path) => import(pathToFileURL(`${process.cwd()}/scripts/${path}`).href);
const { chromium } = await import(pathToFileURL(`${process.cwd()}/node_modules/playwright/index.mjs`).href);
const { startEmpty, usedDevice } = await at('pictures/device.mjs'); const { fillWorld } = await at('pictures/world.mjs'); const { screensOf } = await at('pictures/screens.mjs');
const out = `${process.cwd()}/test-results/narrow`; mkdirSync(out, { recursive: true });
const only = process.argv[2] ? new RegExp(process.argv[2]) : /./;
const app = await startEmpty(chromium, process.cwd());
try {
  const world = await fillWorld(app);
  const context = await usedDevice(app, { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 }, {});
  const page = await app.tab(context, world.people.theo); page.setDefaultTimeout(30_000);
  const open = screensOf(page, world, 'theo');
  await open.room('general');
  const panels = { chat: `channel:${world.rooms.general}`, people: 'users', dms: 'dms', notes: 'notes', scratchpad: 'scratchpad', planner: 'planner-tasks', wiki: 'wiki', forum: 'forum' };
  for (const [name, id] of Object.entries(panels)) {
    if (!only.test(name)) continue;
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(async ({ id, name }) => {
      const panels = await import('/src/lib/detachedPanels.ts');
      return name === 'chat' ? panels.openChannelWindow({ id: id.slice(8), name: 'general' }) : panels.openPanelWindow(id);
    }, { id, name })]);
    popup.setDefaultTimeout(40_000);
    console.log(name, 'opens at', JSON.stringify(await popup.evaluate(() => [innerWidth, innerHeight])));
    await popup.locator('.detached__body, .panel-window__body').first().waitFor(); await popup.waitForTimeout(2500);
    for (const [w, h] of [[460, 720], [300, 480], [220, 480], [220, 200], [320, 200]]) {
      await popup.setViewportSize({ width: w, height: h }); await popup.waitForTimeout(500);
      await popup.screenshot({ path: `${out}/${name}-${w}x${h}.png` });
      const wide = await popup.evaluate(() => { const seen = []; for (const one of document.querySelectorAll('body *')) { const r = one.getBoundingClientRect(); if (!r.width || !r.height || r.right <= innerWidth + 1 || getComputedStyle(one).visibility === 'hidden') continue; let inner = one.parentElement, clipped = false; while (inner) { const s = getComputedStyle(inner); if (/auto|scroll|hidden|clip/.test(s.overflowX) && inner.getBoundingClientRect().right <= innerWidth + 1) { clipped = s.overflowX; break; } inner = inner.parentElement; } seen.push(`${one.tagName.toLowerCase()}.${String(one.className?.baseVal ?? one.className).split(' ')[0]} ${Math.round(r.right)}${clipped ? ` (${clipped})` : ''}`); } return [...new Set(seen)].slice(0, 14); });
      const parts = await popup.evaluate(() => Object.fromEntries(['.detached__head', '.messages', '.composer', '.composer__input', '.composer__send', '.privacy-badge--colophon', '.new-messages, .jump-latest'].map((s) => [s, (() => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(' ') : null; })()])));
      console.log(`${name} ${w}x${h}`, JSON.stringify(parts), 'sticks out:', wide.join(', ') || 'nothing');
    }
    if (name === 'chat') {
      // What is pressed in a small window: the hover keys, the privacy words, the plus, the emoji panel, a message's menu, typed text.
      for (const [w, h] of [[460, 720], [220, 200]]) {
        await popup.setViewportSize({ width: w, height: h }); await popup.waitForTimeout(600);
        const snap = async (what) => { await popup.waitForTimeout(500); await popup.screenshot({ path: `${out}/chat-${w}x${h}-${what}.png` }); };
        const attempt = async (what, run) => { try { await run(); await snap(what); } catch (error) { console.log(`chat ${w}x${h} ${what} FAILED`, String(error).split('\n')[0]); } await popup.keyboard.press('Escape'); await popup.waitForTimeout(300); };
        await attempt('hover', () => popup.locator('.messages-pane .message').last().hover({ timeout: 4000 }));
        await attempt('privacy', () => popup.locator('.privacy-badge__key').click({ timeout: 4000 }));
        await attempt('menu', () => popup.locator('.messages-pane .message').last().click({ button: 'right', timeout: 4000 }));
        await attempt('emoji', () => popup.locator('.composer__tool').last().click({ timeout: 4000 }));
        await attempt('attach', () => popup.locator('.composer__tool').first().click({ timeout: 4000 }));
        await attempt('typed', async () => { await popup.locator('.composer__input').fill('one line of words that is longer than this window is wide, so it takes two or three'); });
        await popup.locator('.composer__input').fill('');
        console.log(`chat ${w}x${h} keys:`, await popup.evaluate(() => [...document.querySelectorAll('.composer button')].map((b) => b.getAttribute('aria-label') ?? b.textContent.trim()).join(' | ')));
      }
    }
    await popup.close(); await page.waitForTimeout(500);
  }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await app.stop?.(); await app.close?.(); process.exit(); }
