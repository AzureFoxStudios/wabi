// Panels with "only you" beside their name, a question over the panel, at several sizes. node .bench/tagged.mjs APP
import { startApp, sh, sleep, shots } from './lab.mjs';
const app = await startApp(process.argv[2], { extraEnv: { GDK_BACKEND: 'x11' } });
const inPanel = (script, ...args) => app.run(`const { page } = window.__panel; const doc = page.document; ${script}`, ...args);
const shot = (name) => sh('import', '-window', 'root', `${shots}/${name}.png`);
const id = () => app.run('return window.__panel.page.document.title').then((title) => sh('xdotool', 'search', '--onlyvisible', '--name', `^${title.split(' ')[0]}`).split('\n').at(-1));
const sizes = [[460, 600], [240, 420], [240, 240], [420, 240]];
const look = async (name) => { for (const [width, height] of sizes) { const one = await id(); sh('xdotool', 'windowsize', one, `${width}`, `${height}`); sh('xdotool', 'windowmove', one, '300', '200'); await sleep(900); shot(`${name}-${width}x${height}`);
  console.log('ok  ', name, `${width}x${height}`, JSON.stringify(await inPanel('const r = (one) => one && (({ left, top, right, bottom }) => [left, top, right, bottom].map(Math.round))(one.getBoundingClientRect()); const head = doc.querySelector(".detached__head"); return { head: r(head), name: r(head.querySelector(".w-panel__name")), tag: r(head.querySelector(".w-panel__tag")), keys: [...head.querySelectorAll("button")].map(r), bar: page.getComputedStyle(doc.documentElement).getPropertyValue("--desktop-titlebar-height"), dialog: r(doc.querySelector(".w-dialog")) }'))); } };
try {
  await app.run('const one = [...document.querySelectorAll("button")].filter((one) => /^Notes/.test(one.textContent.trim()) && one.getBoundingClientRect().left > innerWidth - 60)[0]; const r = one.getBoundingClientRect(); one.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 5, clientY: r.y + 20 }))'); await sleep(900);
  await app.press('[role=menuitem]', '^Open in its own window'); await sleep(2500); await look('notes'); await inPanel('doc.querySelector(".detached__close").click()'); await sleep(1200);
  await app.type('.composer__input', 'the first message\uE007'); await sleep(1200);
  await app.menu(); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(2500);
  await inPanel('const one = [...doc.querySelectorAll(".messages .message")].at(-1); const r = one.getBoundingClientRect(); one.dispatchEvent(new page.PointerEvent("pointerdown", { bubbles: true })); one.dispatchEvent(new page.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 80, clientY: r.y + 8 }))'); await sleep(900);
  await inPanel('[...doc.querySelectorAll("[role=menuitem]")].find((one) => /^Delete/.test(one.textContent.trim()))?.click()'); await sleep(900); await look('question');
} catch (error) { console.error('FAIL', error.message); shot('tagged-failed'); }
await app.stop();
