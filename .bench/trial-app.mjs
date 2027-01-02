// Step 3 in the real Linux app: a panel drawn by the main window in a window of its own. trial-app.mjs APP
import { startApp, sh, sleep, shots } from './lab.mjs';
const wayland = process.env.SCREEN === 'wayland';
const app = await startApp(process.argv[2], { extraEnv: wayland ? {} : { GDK_BACKEND: 'x11' } });
const ok = (what, yes, more = '') => console.log(yes ? 'ok  ' : 'FAIL', what, typeof more === 'string' ? more : JSON.stringify(more));
const attempt = async (what, run) => { try { const more = await run(); ok(what, more !== false && more !== null, more === true || more === undefined || more === false ? '' : more); } catch (error) { ok(what, false, String(error.message).slice(0, 400)); } };
const screen = (name) => { if (wayland) return sh('python3', '.bench/shot.py', `${shots}/${name}.png`); return sh('import', '-window', 'root', `${shots}/${name}.png`); };
const x11 = () => app.until(() => { const found = sh('xdotool', 'search', '--onlyvisible', '--name', '^#?general'); return /^\d+/.test(found) && found.split('\n').at(-1); }, 'the X11 window', 8000);
/** Runs in the main window, with the panel's own as `page`. */
const inPanel = (script, ...args) => app.run(`const { page, marks, label } = window.__panel ?? {}; const doc = page?.document; ${script}`, ...args);
const at = async (selector) => { const [x, y] = await inPanel('const r = [...doc.querySelectorAll(arguments[0])].at(-1).getBoundingClientRect(); return [r.x + Math.min(r.width / 2, 200), r.y + r.height / 2]', selector); const o = sh('xwininfo', '-id', await x11()); const n = (w) => Number(o.match(new RegExp(`${w}:\\s+(-?\\d+)`))?.[1]); return [Math.round(n('Absolute upper-left X') + x), Math.round(n('Absolute upper-left Y') + y)]; };
const press = async (selector, button = '1') => { const [x, y] = await at(selector); sh('xdotool', 'mousemove', `${x}`, `${y}`); await sleep(250); sh('xdotool', 'click', button); };
try {
  // Something to read.
  await app.type('.composer__input', 'the first message\uE007'); await sleep(900);
  for (let i = 0; i < 12; i++) { await app.type('.composer__input', `line ${i}\uE007`); await sleep(1300); }
  const handles = (await app.handles()).length;
  await app.menu(); await app.press('[role=menuitem]', '^Open in a new window');
  await attempt('the window is there and the page reaches into it', async () => app.until(() => inPanel('return doc?.querySelectorAll(".messages .message").length > 0 && { messages: doc.querySelectorAll(".messages .message").length, label, size: `${page.innerWidth}x${page.innerHeight}`, marks: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, Math.round(v - marks.pressed)])) }'), 'messages', 15_000));
  await sleep(1500); screen('a-open');
  ok('windows WebDriver sees', true, `${handles} -> ${(await app.handles()).length}`);
  await attempt('styled like the page', () => inPanel('return [getComputedStyle(doc.querySelector(".detached")).backgroundColor, getComputedStyle(doc.querySelector(".detached__title")).fontFamily.slice(0, 40), doc.styleSheets.length, document.styleSheets.length].join(" | ")'));
  await attempt('visibility, focus', () => inPanel('return `main ${document.visibilityState} ${document.hasFocus()}, panel ${doc.visibilityState} ${doc.hasFocus()}`'));
  if (!wayland) {
    await attempt('typed by keyboard, sent', async () => { await press('.composer__input'); sh('xdotool', 'type', '--delay', '40', 'typed in the panel'); await sleep(500); const typed = await inPanel('return doc.querySelector(".composer__input").value'); sh('xdotool', 'key', 'Return'); await sleep(1200); const sent = await inPanel('return [...doc.querySelectorAll(".messages .message")].at(-1).innerText.includes("typed in the panel")'); return sent && typed; });
    await attempt('a menu', async () => { await press('.messages .message', '3'); await sleep(700); screen('b-menu'); const there = await inPanel('return `panel ${doc.querySelectorAll("[role=menu]").length}, main ${document.querySelectorAll("[role=menu]").length}`'); sh('xdotool', 'key', 'Escape'); await sleep(400); return `${there}, after Escape ${await inPanel('return doc.querySelectorAll("[role=menu]").length')}`; });
    await attempt('a tip', async () => { const [x, y] = await at('.composer__tool'); sh('xdotool', 'mousemove', `${x}`, `${y}`); await sleep(1400); screen('c-tip'); return inPanel('return doc.querySelector(".w-tip:not([hidden])")?.textContent'); });
    await attempt('the emoji panel', async () => { await press('.composer__tool'); await sleep(1500); sh('xdotool', 'type', '--delay', '40', 'pizza'); await sleep(900); screen('d-emoji'); const focus = await inPanel('return `${doc.activeElement?.tagName} "${doc.activeElement?.value}"`'); sh('xdotool', 'key', 'Return'); await sleep(500); sh('xdotool', 'key', 'Escape'); return `${focus}, then ${await inPanel('return doc.querySelector(".composer__input").value')}`; });
    await attempt('a question (delete)', async () => { await press('.messages .message', '3'); await sleep(500); await inPanel('[...doc.querySelectorAll("[role=menuitem]")].find((one) => /^Delete/.test(one.textContent.trim())).click()'); await sleep(900); screen('e-question'); const there = await inPanel('return `panel ${doc.querySelectorAll(".w-dialog").length}, main ${document.querySelectorAll(".w-dialog").length}`'); sh('xdotool', 'key', 'Escape'); await sleep(400); return there; });
    await attempt('pulled thinner', async () => { sh('wmctrl', '-i', '-r', await x11(), '-e', '0,900,100,240,300'); await sleep(900); screen('f-thin'); return inPanel('return `${page.innerWidth}x${page.innerHeight}`'); });
    await attempt('copied by a press in the panel', async () => { await press('.messages .message', '3'); await sleep(500); const entry = await inPanel('const one = [...doc.querySelectorAll("[role=menuitem]")].find((one) => /^Copy( text| message)?$/.test(one.textContent.trim())); const r = one?.getBoundingClientRect(); return r && [r.x + 20, r.y + r.height / 2]'); const o = sh('xwininfo', '-id', await x11()); const n = (w) => Number(o.match(new RegExp(`${w}:\\s+(-?\\d+)`))?.[1]); sh('xdotool', 'mousemove', `${Math.round(n('Absolute upper-left X') + entry[0])}`, `${Math.round(n('Absolute upper-left Y') + entry[1])}`, 'click', '1'); await sleep(700); const copied = sh('timeout', '3', 'xclip', '-o', '-selection', 'clipboard'); sh('xdotool', 'key', 'Escape'); return copied || false; });
  }
  await attempt('the theme goes along', () => inPanel('document.documentElement.style.setProperty("--w-bg2", "rgb(250, 240, 230)"); return new Promise((done) => setTimeout(() => { const seen = getComputedStyle(doc.querySelector(".detached")).backgroundColor; document.documentElement.style.removeProperty("--w-bg2"); done(seen === "rgb(250, 240, 230)"); }, 100))'));
  const slept = async (what) => attempt(what, async () => {
    const state = await inPanel('return `main ${document.visibilityState}, panel ${doc.visibilityState}`');
    const seen = await app.runAsync(`const done = arguments[arguments.length - 1]; const { page } = window.__panel; const doc = page.document; const out = {};
      const begun = performance.now(); requestAnimationFrame(() => { out.frame = Math.round(performance.now() - begun); });
      setTimeout(() => { out.timer100 = Math.round(performance.now() - begun); }, 100);
      let n = 0; const loop = () => { if (performance.now() - begun < 2000) { n++; requestAnimationFrame(loop); } }; requestAnimationFrame(loop);
      let chained = 0; const chain = () => { chained++; if (performance.now() - begun < 2000) setTimeout(chain, 50); }; setTimeout(chain, 50);
      const watch = new ResizeObserver(() => { out.resize ??= Math.round(performance.now() - begun); }); watch.observe(doc.querySelector('.messages'));
      const end = new page.MessageChannel(); page.setTimeout(() => { out.frames = n; out.chained = chained; done(out); }, 3000);`);
    return `${state}: ${JSON.stringify(seen)}`;
  });
  await slept('pictures and timers, the main window there');
  if (!wayland) {
    const main = sh('xdotool', 'search', '--onlyvisible', '--name', 'Wabi').split('\n').find((id) => !/general/.test(sh('xdotool', 'getwindowname', id)));
    sh('xdotool', 'windowminimize', main); await sleep(1500);
  } else await app.run('return window.__TAURI_INTERNALS__.invoke("desktop_shell_action", { action: "minimize" }).catch(String)').catch(() => {});
  await sleep(800); await slept('pictures and timers, the main window minimised');
  await attempt('a message comes while it sleeps', async () => { await inPanel('const field = doc.querySelector(".composer__input"); field.focus(); field.value = "sent while the main window sleeps"; field.dispatchEvent(new Event("input", { bubbles: true })); return true'); await sleep(300); await inPanel('doc.querySelector(".composer__send").click()'); await sleep(2000); screen('g-asleep'); return inPanel('const m = doc.querySelector(".messages"); return `${[...doc.querySelectorAll(".messages .message")].at(-1).innerText.slice(-34).replace(/\\s+/g, " ")} | from the bottom ${Math.round(m.scrollHeight - m.scrollTop - m.clientHeight)}`'); });
  await app.run('window.__TAURI_INTERNALS__.invoke("plugin:window|unminimize", { label: "main" }).catch(() => {})'); await sleep(800);
  await attempt('closed by its X: words stay, nothing is left', async () => { await inPanel('const field = doc.querySelector(".composer__input"); field.value = "not sent yet"; field.dispatchEvent(new Event("input", { bubbles: true }));'); await sleep(400); if (wayland) await inPanel('window.__panel.end()'); else sh('wmctrl', '-i', '-c', await x11()); await sleep(1500); const closed = await inPanel('return page.closed'); await app.menu(); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(2000); return `closed ${closed}, opened again with "${await inPanel('return doc.querySelector(".composer__input")?.value')}"`; });
  await attempt('the main page loads again', async () => { await app.request('POST', `/session/${app.session}/refresh`, {}); await sleep(3000); return wayland ? 'see the picture' : `windows named general: ${sh('xdotool', 'search', '--onlyvisible', '--name', '^#?general') || 'none'}`; });
  screen('h-reloaded');
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; screen('failure'); console.error(app.log.slice(-3000)); }
console.log(app.log.split('\n').filter((line) => /panel|WARN|ERROR/i.test(line)).slice(-15).join('\n'));
await app.stop();
