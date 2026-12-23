// How long a visit to Wabi takes, in a real browser, for one or more server programs by turns.
// Local servers with made-up accounts only. See docs/plans/2026-12-23-first-visit.md.
//
//   node scripts/first-visit/measure.mjs --program before=PATH --program after=PATH
//        [--rounds 5] [--ways direct,proxy] [--lines slow,fast] [--screens 'message field'] [--report FILE] [--picture FILE] [--trace]
//
// direct: HTTP/1.1 straight to 127.0.0.1, slowed by the browser (as scripts/update-rehearsal/first-visit.mjs does).
//         The app keeps no service worker on 127.0.0.1.
// proxy:  HTTPS and HTTP/2 under a made-up name, slowed for everything, with the service worker, as on a real server.
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Person } from '../update-rehearsal/client.mjs';
import { room } from '../update-rehearsal/fill.mjs';
import { argument, start, stop, throwAway, workFolder } from '../update-rehearsal/server.mjs';
import { median } from '../update-rehearsal/statistics.mjs';
import { secureProxy, slowLine } from './line.mjs';

let chromium;
try { ({ chromium } = createRequire(new URL('../../frontend/package.json', import.meta.url))('playwright')); await (await chromium.launch()).close(); } catch { ({ chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')); }

const programs = process.argv.flatMap((word, at) => word === '--program' ? [process.argv[at + 1].split(/=(.*)/s).slice(0, 2)] : []);
if (!programs.length) throw new Error('Name at least one server: --program before=PATH');
const rounds = Number(argument('--rounds') ?? 5), trace = process.argv.includes('--trace');
const ways = (argument('--ways') ?? 'direct,proxy').split(','), lines = (argument('--lines') ?? 'slow,fast').split(','), screens = argument('--screens');
const LINES = {
	slow: { down: 4e6 / 8, up: 1e6 / 8, roundTrip: 80 }, // a middling phone line
	fast: { down: 100e6 / 8, up: 40e6 / 8, roundTrip: 10 }
};
const NAME = 'wabi-check.example', FIELDS = { 'sign-in page': '.login-auth-panel input', 'message field': '.composer__input' };
const root = await workFolder('wabi-visits-'), results = {};
const note = (title, program, value) => ((results[title] ??= {})[program] ??= []).push(value);

/** Leaves the browser as the sign-in page does (frontend/scripts/signed-in-page.mjs). */
const signedIn = ({ token, refresh, name, id }) => {
	if (location.protocol === 'about:' || sessionStorage.getItem('made-up-seeded')) return;
	sessionStorage.setItem('made-up-seeded', '1');
	const scope = encodeURIComponent(location.origin);
	sessionStorage.setItem(`wabi_auth_token:${scope}`, token); sessionStorage.setItem(`wabi_refresh_token:${scope}`, refresh);
	localStorage.setItem(`wabi_username:${scope}`, name); localStorage.setItem(`wabi_db_user_id:${scope}`, String(id)); localStorage.setItem('wabi_has_logged_in', 'true');
};

/**
 * Types into the field in the first frame in which one could click on it, and notes when that was.
 * Only text that stays a second counts: until the rooms had arrived, a field was on screen that lost it.
 */
const watchField = field => {
	if (location.protocol === 'about:') return;
	const seen = window.madeUpVisit = { at: 0, lost: 0, kept: false, start: performance.timeOrigin };
	let typedIn = null;
	const look = () => {
		const now = performance.now(), input = document.querySelector(field);
		if (typedIn && (input !== typedIn || input.value !== 'typed')) { typedIn = null; seen.lost++; }
		if (typedIn && now - seen.at > 1000) { seen.kept = true; return; }
		if (!typedIn && input && !input.disabled) {
			const box = input.getBoundingClientRect(), top = box.width && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
			if (top && (top === input || input.contains(top))) { typedIn = input; seen.at = now; input.focus(); input.value = 'typed'; input.dispatchEvent(new Event('input', { bubbles: true })); }
		}
		requestAnimationFrame(look);
	};
	requestAnimationFrame(look);
};

/** Opens a page and waits until this field takes typed text. */
async function visit(page, origin, { way, line }) {
	const debug = await page.context().newCDPSession(page);
	await debug.send('Network.enable');
	if (way === 'direct') await debug.send('Network.emulateNetworkConditions', { offline: false, downloadThroughput: LINES[line].down, uploadThroughput: LINES[line].up, latency: LINES[line].roundTrip });
	const asked = new Map();
	debug.on('Network.requestWillBeSent', ({ requestId, request, timestamp }) => asked.set(requestId, { url: request.url, sent: timestamp }));
	debug.on('Network.responseReceived', ({ requestId, response }) => { const one = asked.get(requestId); if (one) Object.assign(one, { answered: response.timing?.receiveHeadersEnd, cached: response.fromDiskCache || response.fromServiceWorker }); });
	debug.on('Network.loadingFinished', ({ requestId, encodedDataLength, timestamp }) => {
		const one = asked.get(requestId); if (one) Object.assign(one, { done: timestamp, wall: Date.now(), bytes: encodedDataLength });
	});
	await page.goto(origin, { waitUntil: 'commit' });
	// `watchField` below notes the time in the page itself: Playwright looks for a field only twice a second.
	const answer = await page.waitForFunction(() => window.madeUpVisit?.kept && window.madeUpVisit, null, { timeout: 60_000, polling: 100 })
		.catch(async error => { if (argument('--picture')) await page.screenshot({ path: argument('--picture') }); error.visit = await page.evaluate(() => window.madeUpVisit).catch(() => undefined); throw error; });
	const { at, lost, start } = await answer.jsonValue();
	const until = [...asked.values()].filter(one => one.bytes > 0 && !one.cached && one.wall <= start + at);
	const seen = { ms: at, files: until.length, kB: until.reduce((sum, one) => sum + one.bytes, 0) / 1000, 'times text was lost': lost };
	if (trace) {
		const all = [...asked.values()], first = Math.min(...all.map(one => one.sent));
		for (const one of all) console.log(`    ${((one.sent - first) * 1000).toFixed(0).padStart(6)} ${one.done ? ((one.done - first) * 1000).toFixed(0).padStart(6) : '     -'} ${String(Math.round(one.bytes ?? 0)).padStart(8)} ${one.cached ? 'c' : ' '} ${one.url.replace(origin, '').slice(0, 110)}`);
	}
	await debug.detach();
	return seen;
}

const servers = {};
for (const [name, program] of programs) {
	const server = await start(program, join(root, name));
	const owner = await new Person('made_up_owner', server).register();
	const lobby = await room(owner, 'lobby'); await owner.put(`/api/channels/${lobby}/retention`, { retention: 'forever' });
	const member = await new Person('made_up_member', server).register();
	await member.post(`/api/channels/${lobby}/join`);
	// A new member lands on the welcome page, and a message field only flashes up before it.
	await member.post('/api/server-center/reception/complete');
	await member.connect(); await member.enter(lobby); for (let at = 0; at < 60; at++) await member.say(lobby, `made-up message ${at}`); member.disconnect();
	servers[name] = { server, member };
	if (ways.includes('proxy')) {
		servers[name].proxy = await secureProxy(server.port, root, NAME);
		for (const line of lines) servers[name][line] = await slowLine(servers[name].proxy.port, LINES[line]);
	}
}

// Nothing here may leave this machine, so a proxy for the outside world is not handed on.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
const browser = await chromium.launch({ env, args: ['--no-proxy-server', `--host-resolver-rules=MAP ${NAME} 127.0.0.1`, '--ignore-certificate-errors'] });
for (let round = 0; round < rounds; round++) {
	// A sign-in lasts fifteen minutes, a long measurement longer.
	for (const { member } of Object.values(servers)) await member.signIn();
	for (const way of ways) for (const line of lines) for (const [name] of round % 2 ? [...programs].reverse() : programs) {
	const { server, member } = servers[name];
	const origin = way === 'direct' ? server.origin : `https://${NAME}:${servers[name][line].port}`;
	const times = [];
	for (const [screen, field] of Object.entries(FIELDS).filter(([screen]) => !screens || screens.split(',').includes(screen))) {
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
		if (screen === 'message field') await context.addInitScript(signedIn, { token: member.token, refresh: member.refresh, name: member.name, id: member.id });
		await context.addInitScript(watchField, field);
		const visits = [], page = await context.newPage();
		for (const which of ['first', 'second']) {
			if (trace) console.log(`\n${name}, ${way}, ${line}, ${screen}, ${which} visit`);
			const seen = await visit(page, origin, { way, line }).catch(error => {
				if (error.name !== 'TimeoutError') throw error;
				const { lost, at } = error.visit ?? {};
				console.log(`NO FIELD within a minute: ${name}, ${way}, ${line}, ${screen}, ${which} visit, round ${round + 1} (text lost ${lost} times, last typed at ${at?.toFixed(0)} ms)`);
			});
			if (!seen) { visits.push('none'); break; }
			for (const [unit, value] of Object.entries(seen)) note(`${way} | ${line} | ${screen} | ${which} | ${unit}`, name, value);
			visits.push(seen.ms.toFixed(0));
			// The second visit is one after the first has finished what it does behind, the worker's copy included.
			if (which === 'first') {
				if (way === 'proxy') await page.evaluate(async () => { for (let at = 0; at < 240 && !navigator.serviceWorker.controller; at++) await new Promise(done => setTimeout(done, 250)); });
			}
			await page.waitForTimeout(500);
			await page.goto('about:blank');
		}
		times.push(`${screen} ${visits.join(' then ')} ms`);
		await context.close();
	}
	console.log(`round ${round + 1}, ${way}, ${line}, ${name}: ${times.join('; ')}`);
}
}
await browser.close();
for (const { server, proxy, slow, fast } of Object.values(servers)) { for (const one of [slow, fast, proxy]) one?.close(); await stop(server); }

const names = programs.map(([name]) => name);
console.log(`\n| way | line | screen | visit | unit | ${names.join(' | ')} |\n|${'---|'.repeat(5 + names.length)}`);
for (const [title, entry] of Object.entries(results)) console.log(`| ${title} | ${names.map(name => { const all = entry[name]; return `${median(all).toFixed(0)} (${Math.min(...all).toFixed(0)}–${Math.max(...all).toFixed(0)})`; }).join(' | ')} |`);
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify(results, null, '\t'));
await throwAway(root);
process.exit(0);
