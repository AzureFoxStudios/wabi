// What a panel's window waits for in the real Linux app: the same page put into a bare window in different ways. why-app.mjs APP
import { startApp, sleep } from './lab.mjs';
const app = await startApp(process.argv[2], { extraEnv: process.env.SCREEN === 'wayland' ? {} : { GDK_BACKEND: 'x11' } });
try {
  for (let i = 0; i < 24; i++) { await app.type('.composer__input', `line ${i}\uE007`); await sleep(1300); }
  await sleep(20_000);
  await app.menu(); await sleep(400); await app.press('[role=menuitem]', '^Open in a new window'); await sleep(4000);
  console.log(await app.run(`const { page } = window.__panel, doc = page.document;
    window.__html = doc.body.innerHTML; window.__root = [...doc.documentElement.attributes].map(({ name, value }) => [name, value]); window.__css = [...doc.head.querySelectorAll('link[rel=stylesheet], style')].map((one) => one.cloneNode(true));
    window.__text = [...doc.styleSheets].map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join('\\n'));
    window.__panel.end();
    return [doc.body.querySelectorAll('*').length + ' elements', window.__css.length + ' sheets', Math.round(window.__text.join('').length / 1000) + ' kB of rules', [...doc.styleSheets].reduce((all, sheet) => all + sheet.cssRules.length, 0) + ' rules', (window.__text.join('').match(/@font-face/g) || []).length + ' font faces', [...doc.fonts].filter((one) => one.status === 'loaded').map((one) => one.family + ' ' + one.weight).join(', ')].join(' | ')`));
  await sleep(1500);
  const ways = {
    'nothing': '',
    'sheets, no page': 'sheets()',
    'page, no sheets': 'html()',
    'sheets and page (as it is)': 'html(); sheets()',
    'as it is, no fonts of its own': 'html(); sheets(); plain()',
    'one <style>': 'html(); one()',
    'constructed sheets': 'html(); made()',
    'constructed, no fonts of its own': 'html(); made(); plain()',
    'constructed, no font faces': 'html(); made(true)',
    'page waits for the sheets': 'sheets(); late = true',
    'only the frame and the field': 'html(); sheets(); for (const one of doc.querySelectorAll(".messages .message")) one.remove()',
    'three messages': 'html(); sheets(); [...doc.querySelectorAll(".messages .message")].slice(0, -3).forEach((one) => one.remove())'
  };
  for (let round = 0; round < 3; round++) for (const [name, way] of Object.entries(ways)) {
    const marks = await app.runAsync(`const done = arguments[arguments.length - 1]; (async () => {
      const from = performance.now(), at = {}, mark = (name) => { at[name] = Math.round(performance.now() - from); };
      const page = await window.__bare(), doc = page.document; mark('open'); let late = false; const loads = [];
      for (const [name, value] of window.__root) if (name === 'style') doc.documentElement.style.cssText = value; else doc.documentElement.setAttribute(name, value);
      const html = () => { doc.body.innerHTML = window.__html; };
      const sheets = () => { for (const one of window.__css) { const twin = doc.importNode(one, true); if (twin.nodeName === 'LINK') loads.push(new Promise((ok) => { twin.onload = twin.onerror = ok; })); doc.head.append(twin); } };
      const one = () => { const style = doc.createElement('style'); style.textContent = window.__text.join('\\n'); doc.head.append(style); };
      const made = (bare) => { doc.adoptedStyleSheets = window.__text.map((text) => { const sheet = new page.CSSStyleSheet(); sheet.replaceSync(bare ? text.replace(/@font-face[^}]*}/g, '') : text); return sheet; }); };
      const plain = () => { const style = doc.createElement('style'); style.textContent = '* { font-family: sans-serif !important; }'; doc.head.append(style); };
      ${way}; mark('put');
      await Promise.all(loads); mark('loaded'); if (late) html();
      void doc.body.offsetHeight; mark('laid');
      page.requestAnimationFrame(() => { mark('first'); page.requestAnimationFrame(() => { mark('second'); page.requestAnimationFrame(() => { mark('third'); setTimeout(() => { page.close(); done(at); }, 300); }); }); });
    })().catch((error) => done({ error: String(error) }))`);
    console.log(`${String(round)} ${name.padEnd(36)} ${Object.entries(marks).map(([key, value]) => `${key} ${value}`).join('  ')}`);
    await sleep(700);
  }
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; console.error(app.log.slice(-1500)); }
await app.stop();
