#!/usr/bin/env node
// Two real Linux apps in one voice room: do they hear each other, every time? What counts is what comes out of their speakers.
//
//   node scripts/desktop-call-smoke.mjs Wabi.AppImage [the app of the second one]
//
// An app is an AppImage, or a `wabi-desktop` that is unpacked or just built. They meet on the server that comes with the first;
// WABI_SMOKE_SERVER_BINARY names another one. ROUNDS=20. Needs WebKitWebDriver, xvfb-run, dbus-run-session and PulseAudio. Screen,
// message bus, microphone and speakers of each app are made up, so nobody sees or hears any of it.
//
// SILENT: somebody heard nothing. NOT KNOWN: it could not find out, for example because a made-up sound card did not hold, and that says
// nothing about the apps.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { emptyServer } from '../frontend/scripts/disposable-server.mjs';

assert.ok(process.argv[2], 'Usage: node scripts/desktop-call-smoke.mjs Wabi.AppImage [the app of the second one]');
const ROUNDS = Number(process.env.ROUNDS ?? 20), PASSWORD = 'Two-Linux-apps-2027!';
/** What is heard is looked at in tenths of a second. */
const RATE = 8000, TENTH = RATE / 10;
const scratch = await mkdtemp(join(tmpdir(), 'wabi-two-apps-')), running = [], shown = new Map();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function start(command, args, env, stdio = 'ignore') {
	const child = spawn(command, args, { env: { ...process.env, ...env }, stdio, detached: true }); // with a group of its own, to end all of it
	running.push(child);
	return child;
}
async function until(what, ask, seconds = 30) {
	let last = '';
	for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
		// A page on its way out answers with an error; the next try asks the new one.
		const answer = await Promise.resolve().then(ask).catch((error) => { last = ` (${error.message.slice(0, 300)})`; });
		if (answer) return answer;
	}
	throw new Error(`Did not happen within ${seconds} s: ${what}${last}`);
}
async function freePort() {
	const listener = createServer();
	await new Promise((done) => listener.listen(0, '127.0.0.1', done));
	const { port } = listener.address();
	await new Promise((done) => listener.close(done));
	return port;
}
/** An AppImage starts itself from a folder it mounts, which not every machine lets it. One that was just downloaded may not start at all. */
async function unpacked(path) {
	if (!path.endsWith('.AppImage')) return resolve(path);
	const folder = await mkdtemp(join(scratch, 'app-'));
	await chmod(path, 0o755);
	execFileSync(resolve(path), ['--appimage-extract'], { cwd: folder, stdio: 'ignore', timeout: 120_000 });
	return join(folder, 'squashfs-root/AppRun');
}
/** Is a tenth of a second nothing but this tone? */
function isTone(sound, tone) {
	const turn = 2 * Math.cos(2 * Math.PI * tone / RATE);
	let one = 0, two = 0, energy = 0;
	for (const sample of sound) { const now = sample + turn * one - two; two = one; one = now; energy += sample ** 2; }
	return energy / sound.length > 100 ** 2 && (one * one + two * two - turn * one * two) * 2 / sound.length > 0.5 * energy;
}

const programs = [await unpacked(process.argv[2])];
programs.push(process.argv[3] ? await unpacked(process.argv[3]) : programs[0]);
process.env.WABI_SMOKE_SERVER_BINARY ??= join(dirname(programs[0]), programs[0].endsWith('/AppRun') ? 'usr/bin/wabi-server' : 'wabi-server');
const server = await emptyServer();
async function api(path, body, token) {
	const response = await fetch(`${server.origin}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
	assert.ok(response.ok, `${path}: ${response.status}`);
	return response.json();
}

/** The made-up sound card of an app: a microphone that says one tone, and speakers. It gets no message bus: a PulseAudio takes its name
 *  there, and on a machine that has a bus the second one would end at once, because the first has the name. It gets three tries, and
 *  what it said is printed. Gives back how to ask whether it is still there. */
async function soundCard(name, home, tone, env) {
	for (let tries = 1; ; tries++) {
		let said = '', ended = '';
		await rm(join(home, 'sound'), { force: true });
		const card = start('pulseaudio', ['-n', '--daemonize=no', '--exit-idle-time=-1', '--log-level=info', '--realtime=no', '--high-priority=no', '--no-cpu-limit=yes',
			'-L', `module-native-protocol-unix auth-anonymous=1 socket=${home}/sound`,
			'-L', `module-sine-source source_name=microphone frequency=${tone}`, '-L', 'module-null-sink sink_name=speakers'], { ...env, DBUS_SESSION_BUS_ADDRESS: 'disabled:' }, ['ignore', 'pipe', 'pipe']);
		for (const stream of [card.stdout, card.stderr]) stream.on('data', (text) => { said = `${said}${text}`.slice(-3000); });
		card.on('error', (error) => { ended = error.message; });
		card.on('exit', (code, signal) => { ended ||= `it ended with ${signal ?? code}`; });
		const gone = () => ended && `the sound card of ${name}: ${ended}. ${said}`;
		const there = await until('a sound server', () => ended || Boolean(execFileSync('pactl', ['info'], { env: { ...process.env, ...env }, stdio: 'pipe' })), 20).catch((error) => error.message);
		if (there === true) return gone;
		console.log(`Try ${tries}: ${gone() || `the sound card of ${name} does not answer. ${there} ${said}`}`);
		try { process.kill(-card.pid, 'SIGKILL'); } catch { /* has ended */ }
		if (tries === 3) throw new Error(`no sound card for ${name}`);
		await sleep(2000);
	}
}

/** Somebody at an app of their own, who says one tone without an end. */
async function person(name, program, tone, room) {
	const home = join(scratch, name), env = { HOME: home, PULSE_RUNTIME_PATH: home, PULSE_SERVER: `unix:${home}/sound` };
	for (const folder of ['', 'data', 'config', 'cache']) await mkdir(join(home, folder), { mode: 0o700 });
	const noCard = await soundCard(name, home, tone, env);
	const heard = []; // the last half a minute that came out of the speakers, in tenths of a second, and when
	let rest = Buffer.alloc(0), noEar = '';
	const ear = start('parec', ['--device=speakers.monitor', '--format=s16le', `--rate=${RATE}`, '--channels=1', '--latency-msec=50'], env, ['ignore', 'pipe', 'ignore']);
	ear.on('exit', (code, signal) => { noEar = `nobody listens at the speakers of ${name} any more: ${signal ?? code}`; });
	ear.stdout.on('data', (data) => {
		rest = Buffer.concat([rest, data]);
		for (; rest.length >= TENTH * 2; rest = rest.subarray(TENTH * 2)) heard.push({ at: Date.now(), sound: Array.from({ length: TENTH }, (_, i) => rest.readInt16LE(i * 2)) });
		heard.splice(0, heard.length - 300);
	});

	const port = await freePort();
	start('xvfb-run', ['-a', 'dbus-run-session', '--', 'WebKitWebDriver', `--port=${port}`, '--host=127.0.0.1'], { ...env, XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
		TAURI_WEBVIEW_AUTOMATION: 'true', WABI_SKIP_VIEWER_TEST: '1', WEBKIT_DISABLE_DMABUF_RENDERER: '1' });
	const request = async (method, path, body) => {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
		const { value } = await response.json();
		if (!response.ok || value?.error) throw new Error(`${path}: ${JSON.stringify(value)}`);
		return value;
	};
	await until('the driver of the app', async () => (await request('GET', '/status')).ready);
	const { sessionId } = await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary: program }, timeouts: { pageLoad: 60_000, script: 30_000 } } } });
	const page = (script, ...args) => request('POST', `/session/${sessionId}/execute/sync`, { script, args });
	shown.set(name, () => page('return location.pathname + "\\n" + document.body.innerText'));
	/** As a hand does it: what a script clicks may not start any sound. */
	const press = async (selector) => {
		const element = await request('POST', `/session/${sessionId}/element`, { using: 'css selector', value: selector });
		await request('POST', `/session/${sessionId}/element/${Object.values(element)[0]}/click`, {});
	};
	const door = `[data-channel-id="${room}"] .channel-btn`;
	const ready = async () => { await until(`${name} sees the room`, () => page('return !window.__old && Boolean(document.querySelector(arguments[0])?.offsetParent)', door), 60); await sleep(1000); };

	await until(`the app of ${name}`, () => page('return Boolean(window.__TAURI_INTERNALS__) && !document.getElementById("wabi-boot-shell")'), 60);
	// The server of this window: the first name is for an app of today, the second for one from before January 2027.
	await page('for (const key of ["serverUrlOfTab", "serverUrlSession"]) sessionStorage.setItem(`wabi.${key}`, arguments[0]); location.assign("/")', server.origin);
	await until(`the sign-in page of ${name}`, () => page('return Boolean(document.querySelector("form input[type=password]"))'));
	await page(`const { form } = document.querySelector('form input[type=password]');
		for (const [box, value] of [['[autocomplete=username]', arguments[0]], ['[type=password]', arguments[1]]]) { const input = form.querySelector(box); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }
		form.requestSubmit()`, name, PASSWORD);
	await ready();
	return {
		name, tone,
		broken: () => noCard() || noEar,
		load: async () => { await page('window.__old = true; location.reload()'); await ready(); },
		enter: () => press(door),
		leave: () => press('.voice-status__leave'),
		sees: (people) => until(`${name} sees ${people} in the room`, () => page('return document.querySelectorAll(".voice-member-item").length === arguments[0]', people)),
		/** A second of the other one's tone, all in all: on a busy machine the microphone of such an app has holes. A voice that is lost never comes. */
		hears: (other, since) => until(`${name} hears ${other.name}`, () => heard.filter(({ at, sound }) => at > since && isTone(sound, other.tone)).length >= 10, 20),
		counts: () => page('return JSON.stringify(window.__wabiCallDiagnostics?.().relays)')
	};
}

/** How many rounds somebody heard nothing in, and why the rest is not known. */
let silent = 0, unknown = '';
try {
	const accounts = [];
	for (const name of ['owner', 'Ann', 'Ben']) accounts.push(await api('/auth/register', { username: name, password: PASSWORD }));
	const { id: room } = await api('/channels', { name: 'two-apps', channel_type: 'voice' }, accounts[0].accessToken);
	for (const { accessToken } of accounts.slice(1)) await api(`/channels/${room}/join`, {}, accessToken);
	const ann = await person('Ann', programs[0], 600, room), ben = await person('Ben', programs[1], 1000, room);
	const both = (act) => Promise.all([ann, ben].map(act));
	const later = async (first, second) => { await both((one) => one.load()); await first.enter(); await first.sees(1); await sleep(3000); await second.enter(); };
	const again = async (one, other) => { await one.load(); await other.sees(1); await one.enter(); };
	// Some go on with the call of the round before. A page that was just loaded starts its sound for the first time.
	const ways = [
		['both come at once', async () => { await both((one) => one.load()); await both((one) => one.enter()); }],
		['Ann loads her page again', () => again(ann, ben)],
		['Ben comes later', () => later(ann, ben)],
		['Ben loads his page again', () => again(ben, ann)],
		['Ann comes later', () => later(ben, ann)],
		['both go and come back', async () => { await both((one) => one.leave()); await both((one) => one.sees(0)); await both((one) => one.enter()); }]
	];
	for (let round = 1; round <= ROUNDS; round++) {
		const [way, act] = ways[(round - 1) % ways.length];
		await act();
		await both((one) => one.sees(2));
		const since = Date.now();
		const ears = await Promise.all([[ann, ben], [ben, ann]].map(([one, other]) => one.hears(other, since).then(() => `${one.name} hears ${other.name} after ${((Date.now() - since) / 1000).toFixed(1)} s`, () => `${one.name} HEARS NOTHING`)));
		const good = !ears.some((ear) => ear.includes('NOTHING')), broken = ann.broken() || ben.broken();
		if (!good && broken) throw new Error(broken); // without it nobody can hear anything
		console.log(`${good ? 'ok    ' : 'SILENT'} ${String(round).padStart(2)}. ${way}: ${ears.join(', ')}`);
		if (!good) { silent++; for (const one of [ann, ben]) console.log(`          ${one.name}: ${await one.counts()}`); }
	}
} catch (error) {
	unknown = error.message.replace(/\s+/g, ' ').slice(0, 1500);
	for (const [name, words] of shown) console.log(`The app of ${name} shows: ${(await words().catch(String)).replace(/\s+/g, ' ').slice(0, 800)}`);
} finally {
	for (const child of running.reverse()) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* has ended */ }
	await server.stop();
	await rm(scratch, { recursive: true, force: true });
}
if (silent) console.log(`FAILED: somebody heard nothing in ${silent} rounds of ${ROUNDS}`);
else console.log(unknown ? `NOT KNOWN: ${unknown}` : `PASS: in all of ${ROUNDS} rounds both heard each other`);
process.exit(silent || unknown ? 1 : 0);
