// From the press until the channel can be read in a window of its own, in the real Linux app. open-app.mjs APP [rounds]. The same for both builds.
import { startApp, sleep } from './lab.mjs';
const wayland = process.env.SCREEN === 'wayland', rounds = Number(process.argv[3] ?? 6);
const app = await startApp(process.argv[2], { extraEnv: wayland ? {} : { GDK_BACKEND: 'x11' } });
const median = (all) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)];
/** Resolves with the time at which the last line stands there with the page's look. `where`: the window to look in. */
const SEEN = `const done = arguments[arguments.length - 1], page = WHERE, until = Date.now() + 20000;
  const words = arguments[0], look = () => { const doc = page.document, last = [...doc.querySelectorAll('.messages .message')].at(-1), frame = doc.querySelector('.detached');
    if (last?.textContent.includes(words)) { const box = last.getBoundingClientRect(); if (box.height && box.top < page.innerHeight && box.bottom > 0 && getComputedStyle(frame).backgroundColor !== 'rgba(0, 0, 0, 0)') return page.requestAnimationFrame(() => done(Date.now())); }
    if (Date.now() > until) return done(0); page.requestAnimationFrame(look); }; look();`;
try {
  // No faster than a person may write.
  for (let i = 0; i < 24; i++) { await app.type('.composer__input', `line ${i}\uE007`); await sleep(1300); }
  const words = (await app.run('return [...document.querySelectorAll(".messages .message")].at(-1).textContent')).match(/line \d+/)?.[0]; console.log(`   ${await app.run('return document.querySelectorAll(".messages .message").length')} messages, the last one: ${words}`);
  await sleep(25_000);
  const took = [];
  for (let i = 0; i < rounds; i++) {
    const before = new Set(await app.handles()); await app.menu(); await sleep(400);
    const at = await app.run(`window.__panel = null; const now = Date.now(); [...document.querySelectorAll('[role=menuitem]')].find((one) => /^Open in a new window/.test(one.textContent.trim())).click(); return now`);
    let seen = 0, drawn = false;
    for (const end = Date.now() + 25_000; !seen && Date.now() < end;) {
      if (await app.run('return Boolean(window.__panel?.page)').catch(() => false)) { drawn = true; seen = await app.runAsync(SEEN.replace('WHERE', 'window.__panel.page'), words); break; }
      const handle = (await app.handles()).find((one) => !before.has(one)); if (!handle) continue;
      if (await app.run('return Boolean(window.__panel?.page)').catch(() => false)) continue;
      await app.show(handle); seen = await app.runAsync(SEEN.replace('WHERE', 'window'), words).catch(() => 0); if (!seen) await app.show(app.main);
    }
    const marks = drawn ? await app.run('const { marks } = window.__panel; return Object.entries(marks).map(([name, at]) => `${name} ${Math.round(at - marks.pressed)}`).join(", ")') : '';
    if (!seen) throw new Error('never seen'); took.push(seen - at); console.log(`   ${drawn ? 'drawn' : 'a page of its own'}: ${seen - at} ms ${marks}`);
    if (drawn) await app.run('window.__panel.end()');
    else { // As a person does it: back beside the page, and closed there.
      const own = (await app.handles()).length; await app.press('.detached__head button', 'beside'); await app.until(async () => (await app.handles()).length < own, 'its end');
      await app.show(app.main); await app.press('.right-panel-zone button', '^close').catch(() => console.log('   the side stays open'));
    }
    await app.show(app.main); await sleep(1500);
  }
  // The same system opening a blank window: nothing of Wabi's is quicker than that.
  if (await app.run('return Boolean(window.__blank)')) { const bare = []; for (let i = 0; i < 4; i++) { bare.push(await app.runAsync('const done = arguments[arguments.length - 1]; window.__blank().then(done)')); await sleep(1200); } console.log(`BLANK window ${bare.map((one) => one.join('/')).join(', ')} ms (there/first picture/second)`); }
  console.log(`OPEN median ${median(took)} ms (${took.join(', ')})`);
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; console.error(app.log.slice(-2000)); }
await app.stop();
