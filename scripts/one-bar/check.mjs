// Wabi on one bar of phone signal, in a real browser. Prints what it takes and fails when it got worse. See docs/testing/ONE_BAR.md.
//
//   node scripts/one-bar/check.mjs --program target/release/wabi-server [--line edge] [--report FILE]
//
// The newcomer has nothing on the phone: opens the address, signs in, reads.
// The regular has the app on the phone already: opens it, writes, and writes once more while the signal is gone.
// Both at the same time, each on a line of their own, at a server of their own with made-up accounts. Linux only, about four minutes.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { PASSWORD, Person } from '../update-rehearsal/client.mjs';
import { room } from '../update-rehearsal/fill.mjs';
import { argument, pause, start, stop, throwAway, workFolder } from '../update-rehearsal/server.mjs';
import { oneBar } from './one-bar.mjs';

const { chromium } = createRequire(new URL('../../frontend/package.json', import.meta.url))('playwright');
const program = argument('--program'), line = argument('--line');
assert.ok(program, 'Name the server program: --program target/release/wabi-server');

// `limit` is a little above what it takes now, so that nothing gets worse unnoticed. `goal` is where it has to go; lower the limit on the way.
const WANTED = {
	'first visit, sign-in form there': { unit: 's', limit: 65, goal: 6 },
	'first visit, messages there': { unit: 's', limit: 160, goal: 10 },
	'first visit, down the line': { unit: 'kB', limit: 2100, goal: 100 },
	'opened again, messages there': { unit: 's', limit: 20, goal: 2 },
	'opened again, down the line': { unit: 'kB', limit: 110, goal: 20 },
	'opened without any signal, the room is there': { unit: 's', limit: 5, goal: 1 },
	'a message, until the other one has it': { unit: 's', limit: 2, goal: 1 },
	'written while the signal is gone, there after it is back': { unit: 's', limit: 25, goal: 3 }
};
const seen = {};
const show = (value, unit) => `${value.toFixed(unit === 's' && value < 10 ? 1 : 0)} ${unit}`;
const note = (what, value) => { assert.ok(what in WANTED && value > 0, `${what}: ${value}`); seen[what] = value; console.log(`  ${what}: ${show(value, WANTED[what].unit)}`); };

const FORM = '.login-auth-panel input[autocomplete="username"]', FIELD = '.composer__input', MESSAGES = '.messages .message';
/** Notes in the page itself when each of these is on the screen for the first time. */
const noteWhenThere = wanted => {
	const there = window.there = {};
	const look = () => {
		for (const [name, css] of Object.entries(wanted)) if (!there[name] && document.querySelector(css)?.getClientRects().length) there[name] = performance.now();
		requestAnimationFrame(look);
	};
	requestAnimationFrame(look);
};
/** Asks the page. On a slow line a question can hang for minutes, so it counts as unanswered after ten seconds. */
const ask = (page, question, given) => Promise.race([page.evaluate(question, given).catch(() => undefined), pause(10_000)]);
/** Seconds from opening the page until this was on the screen. */
async function there(page, name, meanwhile = () => {}) {
	for (const end = Date.now() + 6 * 60_000; Date.now() < end; await pause(50)) {
		const at = await ask(page, name => window.there?.[name], name);
		if (at) return at / 1000;
		await meanwhile();
	}
	const words = await ask(page, () => document.body?.innerText.replace(/\s+/g, ' ').slice(0, 300));
	throw new Error(`"${name}" did not appear within six minutes. On the screen: ${words ?? 'nothing, the page does not answer'}`);
}

/** A phone keeps one address. Behind it is the slow line or, to get things ready, no line at all. */
async function phone(server) {
	const slow = await oneBar(server.origin, ...line ? ['--line', line] : []), pairs = new Set();
	let way = slow.door;
	const door = net.createServer(socket => {
		const { hostname, port } = new URL(way), on = net.connect(Number(port), hostname), pair = [socket, on];
		const end = () => { pairs.delete(pair); for (const one of pair) one.destroy(); };
		pairs.add(pair);
		for (const one of pair) one.setNoDelay(true).on('error', end).on('close', end);
		socket.pipe(on).pipe(socket);
	});
	await once(door.listen(0, '127.0.0.1'), 'listening');
	// A name, because Wabi keeps nothing on the device for 127.0.0.1.
	const address = `http://wabi.test:${door.address().port}`;
	// The full Chromium: Playwright's small one takes no made-up address for a secure one, and then nothing is kept on the device.
	const browser = await chromium.launch({ channel: 'chromium', args: ['--no-proxy-server', '--host-resolver-rules=MAP wabi.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${address}`] });
	const device = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
	return {
		slow,
		take: next => { way = next; for (const pair of [...pairs]) for (const one of pair) one.destroy(); },
		async open() {
			const page = await device.newPage();
			await page.addInitScript(noteWhenThere, { form: FORM, field: FIELD, messages: MESSAGES, room: '.messages-pane' });
			await page.goto(address, { waitUntil: 'commit', timeout: 6 * 60_000 });
			return page;
		},
		async close() { await browser.close(); door.close(); slow.stop(); }
	};
}
async function signIn(page, name) {
	await page.fill(FORM, name); await page.fill('.login-auth-panel input[type="password"]', PASSWORD); await page.keyboard.press('Enter');
}
const down = async phone => (await phone.slow.meter(true)).down.line / 1000;

async function newcomer(server, name) {
	const own = await phone(server), page = await own.open();
	note('first visit, sign-in form there', await there(page, 'form'));
	await signIn(page, name);
	// The page may give up while its files are still coming. A person tries again.
	const again = async () => { if (await ask(page, form => document.querySelector(form)?.getClientRects().length > 0 && /timed out/i.test(document.body.innerText), FORM)) { console.log('  sign-in gave up and was tried again'); await signIn(page, name); await pause(2000); } };
	note('first visit, messages there', await there(page, 'messages', again));
	note('first visit, down the line', await down(own));
	await own.close();
}

async function regular(server, name, friend) {
	const own = await phone(server);
	own.take(server.origin); // Gets ready without the line.
	let page = await own.open();
	await there(page, 'form'); await signIn(page, name); await there(page, 'messages');
	const copied = () => ask(page, async () => {
		const { buildId, assets } = await (await fetch('/precache-manifest.json')).json();
		const copy = (await caches.keys()).find(name => name.startsWith('app-assets-') && name.endsWith(buildId));
		return navigator.serviceWorker.controller && copy && (await (await caches.open(copy)).keys()).length >= assets.length;
	});
	assert.ok(await ask(page, () => isSecureContext), 'this browser keeps nothing on the device for the made-up address');
	const began = Date.now();
	while (!await copied()) { assert.ok(Date.now() - began < 6 * 60_000, 'the app did not get onto the device within six minutes'); await pause(500); }
	console.log(`  (getting ready: the app was on the device ${Math.round((Date.now() - began) / 1000)} s after the first messages)`);
	await page.close();
	own.take(own.slow.door);
	await pause(3000); await down(own);

	page = await own.open();
	note('opened again, messages there', await there(page, 'messages'));
	note('opened again, down the line', await down(own));

	/** Sends this and says when the friend, who has good signal, had it. */
	const say = async text => {
		await page.fill(FIELD, text);
		const pressed = Date.now(), arrived = friend.hears(text);
		await page.keyboard.press('Enter');
		return { pressed, at: await arrived };
	};
	await there(page, 'field');
	// The middle one of three: a lost packet or two would make a single one slow.
	const three = [];
	for (const text of ['first made-up line', 'second made-up line', 'third made-up line']) { const { pressed, at } = await say(text); three.push(at - pressed); await pause(2000); }
	note('a message, until the other one has it', three.sort((a, b) => a - b)[1] / 1000);

	await own.slow.drop(15);
	const back = Date.now() + 15_000;
	await pause(1000);
	const late = await say('written while the signal is gone');
	assert.ok(late.at > back - 1000, 'the message arrived although the signal was gone: the hole does not work');
	note('written while the signal is gone, there after it is back', Math.max(0.1, (late.at - back) / 1000));
	await pause(10_000);
	assert.equal(friend.times('written while the signal is gone'), 1, 'the message arrives once');

	// The room is drawn by the app's own files, so all of them have to be on the device.
	await page.close(); await own.slow.drop(60);
	page = await own.open();
	note('opened without any signal, the room is there', await there(page, 'room'));
	await own.close();
}

const root = await workFolder('wabi-one-bar-'), server = await start(resolve(program), join(root, 'server'));
try {
	const owner = await new Person('made_up_owner', server).register(); // The first account owns the server, so it comes alone.
	const [friend, ...phones] = await Promise.all(['made_up_friend', 'made_up_newcomer', 'made_up_regular'].map(name => new Person(name, server).register()));
	// The room that Wabi opens by itself: a new server has one, else it gets one.
	const list = await owner.ok('/api/channels'), first = (list.channels ?? list).find(one => one.name === 'general');
	const lobby = first?.id ?? await room(owner, 'lobby');
	await owner.put(`/api/channels/${lobby}/retention`, { retention: 'forever' });
	for (const one of [friend, ...phones]) { await one.post(`/api/channels/${lobby}/join`); await one.post('/api/server-center/reception/complete'); }
	await friend.connect(); await friend.enter(lobby);
	for (let at = 0; at < 60; at++) await friend.say(lobby, `made-up message ${at}`);
	const heard = [];
	friend.socket.on('message', message => heard.push({ at: Date.now(), text: JSON.stringify(message) }));
	friend.times = text => heard.filter(one => one.text.includes(text)).length;
	friend.hears = async text => {
		for (const end = Date.now() + 240_000; Date.now() < end; await pause(5)) { const one = heard.find(one => one.text.includes(text)); if (one) return one.at; }
		throw new Error(`"${text}" never arrived`);
	};
	await Promise.all([newcomer(server, 'made_up_newcomer'), regular(server, 'made_up_regular', friend)]);
	friend.disconnect();
} finally { try { await stop(server); } finally { await throwAway(root); } }

const worse = Object.entries(WANTED).filter(([what, { limit }]) => !line && !(seen[what] <= limit));
console.log(`\n| ${line ?? 'one bar'} | now | limit | goal |\n|---|---|---|---|`);
for (const [what, { unit, limit, goal }] of Object.entries(WANTED)) console.log(`| ${what} | ${show(seen[what], unit)} | ${line ? '' : show(limit, unit)} | ${line ? '' : show(goal, unit)} |`);
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify(seen, null, '\t'));
if (worse.length) console.error(`\nOver the limit: ${worse.map(([what]) => what).join('; ')}`);
process.exit(worse.length ? 1 : 0);
