// From the press on "Open in a new window" until the channel can be read there. Good line and one bar, the page as the server hands it out.
// From frontend/, with a static build in build/: node ../.bench/open.mjs [rounds=5]
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { oneBar, ownPage } from './one-bar.mjs';
import { explain } from './lag/explain.mjs';
const here = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const { chromium } = await here('node_modules/playwright/index.mjs');
const { emptyServer } = await here('scripts/disposable-server.mjs');
const { apiOf } = await here('scripts/signed-in-page.mjs');
const { personOnline } = await here('scripts/history-pages.mjs');
const rounds = Number(process.argv[2] ?? 5), shots = `${process.cwd()}/test-results/open`; mkdirSync(shots, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms)), median = (all) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)];
const server = await emptyServer(), api = apiOf(server.origin), front = await ownPage(server.origin, 'build');
const mira = await api.register('mira'), nora = await api.register('nora');
const rooms = {};
for (const name of ['harbour', 'workshop', 'garden', 'attic', 'cellar', 'roof', 'kitchen', 'porch']) {
	const { body } = await api('/channels', { token: mira.token, body: { name, channel_type: 'text' } });
	rooms[name] = body.id; await api(`/channels/${body.id}/join`, { token: nora.token, body: {} });
}
await api('/server-center/reception/complete', { token: mira.token });
const other = await personOnline(server.origin, nora, 'nora');
for (const id of Object.values(rooms)) for (let i = 0; i < 40; i++) await other.say(id, `line ${i}, said in here a while ago`);

const measure = async (what, address, launch, limit) => {
	const browser = await chromium.launch(launch), context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
	await context.addInitScript(({ person, address }) => {
		const scope = encodeURIComponent(address);
		for (const [store, kept] of [[localStorage, 'persisted_'], [sessionStorage, '']]) { store.setItem(`wabi_${kept}auth_token:${scope}`, person.token); store.setItem(`wabi_${kept}refresh_token:${scope}`, person.refresh); }
		localStorage.setItem(`wabi_username:${scope}`, person.name); localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.id)); localStorage.setItem('wabi_has_logged_in', 'true');
	}, { person: mira, address });
	// Where the time goes in a window that the page draws itself.
	await context.addInitScript(() => {
		const own = window.open, now = () => performance.timeOrigin + performance.now();
		window.open = function (...words) {
			const from = now(), one = own.apply(window, words), log = { press: window.__pressed, asked: from, there: now(), loads: [] };
			window.__opens = log; if (!one || words[0] !== 'about:blank') return one;
			one.requestAnimationFrame(() => { log.picture = now(); });
			new MutationObserver((_all, watch) => { const page = one.document; log.sheets ??= page.querySelector('link') ? now() : undefined; log.frame ??= page.querySelector('.detached') ? now() : undefined; log.list ??= page.querySelector('.messages') ? now() : undefined; if (page.querySelector('.messages .message')) { log.rows = now(); watch.disconnect(); } }).observe(one.document, { childList: true, subtree: true });
			one.document.addEventListener('load', (event) => { log.loads.push([event.target.href?.split('/').pop() ?? event.target.nodeName, now()]); }, true);
			return one;
		};
	});
	const page = await context.newPage(); page.setDefaultTimeout(limit);
	await page.goto(address); await page.locator('.composer__input').first().waitFor();
	const row = (name) => page.locator(`[data-channel-id="${rooms[name]}"]`).first();
	await row('harbour').waitFor(); await row('workshop').click(); await page.locator('.messages .message', { hasText: 'line 39' }).first().waitFor(); await row('harbour').click();
	// What comes later by itself has come.
	await pause(limit > 60_000 ? 60_000 : 25_000);
	const known = [];
	const open = async (name) => {
		const asked = [], sockets = [];
		const seen = (request) => asked.push(request.url()), heard = (socket) => sockets.push(socket.url());
		const watch = (one) => { one.on('websocket', heard); }; context.on('request', seen); context.on('page', watch); page.on('websocket', heard);
		await row(name).click({ button: 'right' });
		const entry = page.getByRole('menuitem', { name: /open in a new window/i }); await entry.waitFor();
		await entry.evaluate((one) => one.addEventListener('click', () => { window.__pressed = performance.timeOrigin + performance.now(); }, { capture: true, once: true }));
		const cdp = process.env.PROFILE && await context.newCDPSession(page), events = [];
		if (cdp) { cdp.on('Tracing.dataCollected', (e) => events.push(...e.value)); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.stack'] } }); await cdp.send('Profiler.start'); }
		const [popup] = await Promise.all([page.waitForEvent('popup'), entry.click()]); popup.setDefaultTimeout(limit);
		const at = await popup.waitForFunction(() => {
			const last = [...document.querySelectorAll('.messages .message')].at(-1); if (!last?.textContent.includes('line 39')) return false;
			const { top, bottom } = last.getBoundingClientRect(), look = getComputedStyle(document.querySelector('.detached')).backgroundColor;
			return bottom > top && bottom <= innerHeight && look !== 'rgba(0, 0, 0, 0)' && performance.timeOrigin + performance.now();
		}, null, { polling: 'raf' }).then((one) => one.jsonValue());
		if (cdp) {
			const { profile } = await cdp.send('Profiler.stop'), ended = new Promise((done) => cdp.once('Tracing.tracingComplete', done)); await cdp.send('Tracing.end'); await ended;
			explain(`opening ${name}`, events, profile);
			const byId = new Map(profile.nodes.map((one) => [one.id, one])), up = new Map(); for (const one of profile.nodes) for (const child of one.children ?? []) up.set(child, one.id);
			const whole = {}; profile.samples.forEach((id, i) => { const seen = new Set(); for (let at = id; at; at = up.get(at)) { const { functionName, url, lineNumber } = byId.get(at).callFrame; if (!url) continue; const key = `${functionName || '(anonymous)'} ${url.split('/').pop()}:${lineNumber + 1}`; if (!seen.has(key)) { seen.add(key); whole[key] = (whole[key] ?? 0) + profile.timeDeltas[i] / 1000; } } });
			console.log('   with all they call:', Object.entries(whole).sort((a, b) => b[1] - a[1]).slice(0, 70).map(([key, ms]) => `${ms.toFixed(0)} ${key}`).join(' | '));
			await cdp.detach();
		}
		const took = at - await page.evaluate(() => window.__pressed);
		const log = await page.evaluate(() => window.__opens);
		if (log?.there && !known.length) { const since = (when) => (when ? Math.round(when - log.press) : '-'); console.log(`   asked ${since(log.asked)}, window ${since(log.there)}, its first picture ${since(log.picture)}, sheets asked ${since(log.sheets)}, frame ${since(log.frame)}, list ${since(log.list)}, rows ${since(log.rows)}, sheets there ${log.loads.map(([, when]) => since(when)).join(' ')}, seen ${since(at)}`); console.log(`   ${asked.map((url) => url.split('/').pop().slice(0, 40)).join(' ')}`); }
		await popup.screenshot({ path: `${shots}/${what.replaceAll(' ', '-')}-${name}.png` }).catch(() => {});
		await pause(500); context.off('request', seen); context.off('page', watch); page.off('websocket', heard);
		const bytes = asked.length; await popup.close(); await pause(700);
		return { took, asked: bytes, sockets: sockets.length };
	};
	const say = (kind, all) => console.log(`${what} | ${kind}: median ${Math.round(median(all.map((one) => one.took)))} ms (${all.map((one) => Math.round(one.took)).join(', ')}); requests ${median(all.map((one) => one.asked))}, new connections ${Math.max(...all.map((one) => one.sockets))}`);
	for (let i = 0; i < rounds; i++) known.push(await open('workshop')); say('a channel read before', known);
	const unread = []; for (const name of ['garden', 'attic', 'cellar', 'roof', 'kitchen', 'porch'].slice(0, rounds)) unread.push(await open(name)); say('a channel not opened since the start', unread);
	await browser.close();
};
try {
	await measure('good line', front.address ?? front, {}, 60_000);
	if (process.env.PROFILE) { other.socket.close(); await server.stop(); process.exit(); }
	const line = await oneBar(front.address ?? front);
	await measure('one bar', line.address, line.browser, 240_000); line.stop();
} catch (error) { console.error('FAIL', error.message); process.exitCode = 1; }
other.socket.close(); await server.stop(); process.exit();
