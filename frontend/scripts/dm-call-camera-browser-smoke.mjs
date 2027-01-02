// Cameras and screens during a direct call, with real connections between browser pages: who sees
// what after each change, and which way the app says the call goes. An empty server of its own and
// made-up people; never a server in use.
//   node scripts/dm-call-camera-browser-smoke.mjs
// WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy> puts that app on one side, then on the other.
// WABI_CALL_TEST_THROUGH_RELAY=1 lets both connect only through a coturn started here.
// WABI_CALL_TEST_TRANSPORT=wabidb sends the calls through the server instead (default p2p-only).
// WABI_CALL_TEST_CUT_PATH=1 (needs root and iptables) also takes the network path away during a call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';
import { coturnVersion, SKIPPED, SKIP_TEXT, startCoturn } from '../../scripts/lib/local-coturn.mjs';

const relayOnly = process.env.WABI_CALL_TEST_THROUGH_RELAY === '1';
if (relayOnly && !coturnVersion()) { console.error(SKIP_TEXT); process.exit(SKIPPED); }
const relay = relayOnly ? await startCoturn() : null;
const mode = process.env.WABI_CALL_TEST_TRANSPORT || 'p2p-only';
const direct = mode === 'p2p-only' || mode === 'auto';
const lab = await startCallLab(chromium, relay ? { env: { WABI_TURN_ENABLED: 'true', WABI_TURN_URI: `turn:${relay.host}:${relay.port}`, TURN_HMAC_KEY: relay.secret } } : { mode });
const done = [];
const flowing = { camera: 'moving', sound: true };
/** Both pictures and both voices at once, as each person gets them. */
const sees = (a, b, fromB, fromA, why) => Promise.all([a.sees(b, fromB, why), b.sees(a, fromA, why)]);

/** Makes what both apps say next cross on its way, however fast the computer is. `speaking`: who says something. */
async function crossing(people, act, speaking = people) {
	if (!direct) return act(); // nothing is agreed between the two apps there
	for (const { page } of people) await page.evaluate(async () => {
		const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), emit = socket.emit, held = [];
		socket.emit = function (event, ...rest) { if (event !== 'call-offer') return emit.call(this, event, ...rest); held.push(rest); return this; };
		window.__held = held;
		window.__release = () => { socket.emit = emit; for (const rest of held) socket.emit('call-offer', ...rest); };
	});
	await act();
	for (const { page } of speaking) await page.waitForFunction(() => window.__held.length > 0);
	await Promise.all(people.map(({ page }) => page.evaluate(() => window.__release())));
}
const connections = ({ page }) => page.evaluate(() => window.__peers.filter((pc) => pc.connectionState !== 'closed').length);

/** The way of the call as somebody finds it who looks it up: in the options of the call, and on the page they lead to. */
const route = relayOnly ? 'Through the call helper' : direct ? 'Straight between you' : 'Through this server';
async function looksUpRoute({ page }) {
	await page.locator('.docked-bar').getByRole('button', { name: 'Open' }).click();
	await page.locator('.call-head').getByRole('button', { name: 'Call options' }).click();
	const details = page.getByRole('menuitem', { name: 'Connection details' });
	const inOptions = await details.locator('.menu-hint').innerText();
	await details.click();
	await page.locator('.call-shell').waitFor({ state: 'hidden' }); // the call makes way for the page
	return [inOptions, await page.locator('.calls-conn__facts dt', { hasText: 'Route' }).locator('xpath=following-sibling::dd[1]').innerText()];
}

async function cameras(caller, callee) {
	await lab.connect(caller, callee);
	const made = await caller.page.evaluate(() => window.__peers.length);
	await callee.camera();
	await sees(caller, callee, flowing, { camera: 'none', sound: true }, 'after the person who answered switched the camera on');
	await caller.camera();
	await sees(caller, callee, flowing, flowing, 'after the caller switched it on too');
	await callee.camera();
	await sees(caller, callee, { camera: 'none', sound: true }, flowing, 'after the person who answered switched it off');
	await callee.camera();
	await sees(caller, callee, flowing, flowing, 'after the person who answered switched it on again');
	await caller.camera();
	await sees(caller, callee, flowing, { camera: 'none', sound: true }, 'after the caller switched it off');
	await caller.camera();
	await sees(caller, callee, flowing, flowing, 'after the caller switched it on again');
	for (const one of [caller, callee]) assert.equal(await connections(one), direct ? 1 : 0, `${one.name}: number of direct connections`);
	assert.equal(await caller.page.evaluate(() => window.__peers.length), made, 'the same connection was used the whole call');
	// The caller again at the end: by then the details are open already.
	for (const one of [caller, callee, caller]) assert.deepEqual(await looksUpRoute(one), [route, route], `${one.name}: the way of the call, in its options and on the Calls page`);
	await callee.hangUp();
	await lab.ended(caller, callee);
	done.push('camera on, off and on again, each side', `both can look up which way the call goes: ${route}`);
}

async function bothAtOnce(caller, callee) {
	await lab.connect(caller, callee);
	await crossing([caller, callee], () => Promise.all([caller.camera(), callee.camera()]));
	await sees(caller, callee, flowing, flowing, 'after both switched the camera on at the same moment');
	await crossing([caller, callee], () => Promise.all([caller.camera(), callee.camera()]));
	await sees(caller, callee, { camera: 'none', sound: true }, { camera: 'none', sound: true }, 'after both switched it off at the same moment');
	await crossing([caller, callee], () => Promise.all([caller.camera(), callee.camera()]));
	await sees(caller, callee, flowing, flowing, 'after both switched it on again at the same moment');
	await crossing([caller, callee], () => Promise.all([caller.camera(), callee.camera()]));
	await sees(caller, callee, { camera: 'none', sound: true }, { camera: 'none', sound: true }, 'after both switched it off again');
	// Faster than any answer: what counts is the last choice.
	for (const one of [caller, callee]) await one.page.evaluate(async () => {
		const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), { toggleVideo } = await import('/src/lib/calling.ts');
		for (let press = 0; press < 5; press++) await toggleVideo(socket);
	});
	await sees(caller, callee, flowing, flowing, 'after both pressed the camera button five times quickly');
	await caller.hangUp();
	await lab.ended(caller, callee);
	done.push('both at the same moment, and many quick presses');
}

async function screens(caller, callee) {
	await lab.connect(caller, callee);
	await callee.call('startScreenShare');
	await sees(caller, callee, { screen: true, sound: true }, { screen: false }, 'while the person who answered shares the screen');
	await callee.camera();
	await sees(caller, callee, { ...flowing, screen: true }, { sound: true }, 'with the camera beside the screen');
	await caller.call('startScreenShare');
	await sees(caller, callee, { ...flowing, screen: true }, { screen: true, sound: true }, 'while both share the screen');
	await caller.camera();
	await sees(caller, callee, { ...flowing, screen: true }, { ...flowing, screen: true }, 'with both cameras and both screens');
	await callee.call('stopScreenShare');
	await sees(caller, callee, { ...flowing, screen: false }, { ...flowing, screen: true }, 'after one screen stopped');
	await caller.call('stopScreenShare');
	await sees(caller, callee, { ...flowing, screen: false }, { ...flowing, screen: false }, 'after both screens stopped');
	await caller.hangUp();
	await lab.ended(caller, callee);
	done.push('screens and cameras together, each side and both');
}

/** "Capture frame to whiteboard" and "Open whiteboard" mean the board of the chat the call is in. */
async function boards(caller, callee) {
	const { page, account } = caller;
	await page.getByRole('button', { name: /general/ }).first().click();
	const app = (what) => page.evaluate(async (what) => {
		const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
		if (what === 'room') return read((await import('/src/lib/channelStore.ts')).currentChannel);
		// Rooms that show their board, or for whose board a picture is waiting.
		const { whiteboardPendingImports, whiteboardSurfaces } = await import('/src/lib/whiteboard/whiteboardSurface.ts');
		if (what === 'waiting') return Object.values(read(whiteboardPendingImports)).flat().length;
		const open = Object.entries(read(whiteboardSurfaces)).filter(([, shown]) => shown === 'whiteboard').map(([id]) => id);
		return [...new Set([...open, ...Object.keys(read(whiteboardPendingImports))])];
	}, what);
	const press = async (item) => {
		await page.locator('.call-dock').getByRole('button', { name: 'More' }).click();
		await page.getByRole('menuitem', { name: item }).click();
	};
	const says = (item, words, touched) => {
		const all = []; // a sentence goes after four seconds
		return until(`"${item}" says ${words}`, async () => {
			const said = (await page.locator('.call-dock-feedback').allTextContents()).join(), now = await app('boards');
			if (said !== all.at(-1)) all.push(said);
			return (words.test(said) && now.join() === touched) || { all, now };
		}, 10_000);
	};
	/** Where the pictures lie on a board, as the server has it. */
	const pictures = async (channelId) => {
		const { status, body } = await lab.api(`/whiteboard/boards/channel:${channelId}/document`, { token: account.token, method: 'GET' });
		assert.ok(status === 200 || status === 404, `the board of ${channelId}: ${status}`); // 404: nobody has drawn on it
		return (body.elements ?? []).filter(({ type }) => type === 'image').map(({ x, y }) => `${x}, ${y}`);
	};
	const room = await app('room');
	await lab.connect(caller, callee);
	await callee.call('startScreenShare');
	await caller.sees(callee, { screen: true }, 'to take a picture of');
	const items = ['Capture frame to whiteboard', 'Open whiteboard'];
	for (const item of items) { await press(item); await says(item, /no private chat/, ''); }
	const chat = await page.evaluate(async (id) => (await (await import('/src/lib/socket.ts')).createDM(id)).channelId, callee.stable);
	for (const item of items) { await press(item); await says(item, /haven't allowed that/, ''); }
	await page.evaluate(async (id) => (await import('/src/lib/e2ee.ts')).allowServerReadableRoom(id), chat);
	for (const nth of [1, 2]) {
		await press(items[0]);
		await until(`picture ${nth} waits for the board`, async () => (await app('waiting')) === nth);
	}
	await says(items[0], /Picture taken/, chat);
	assert.equal(await app('room'), room, 'nothing else has opened');
	await page.route('**/images', (upload) => upload.abort(), { times: 1 }); // the line is gone for a moment
	await press(items[1]);
	await page.locator('.whiteboard-stage').waitFor();
	assert.equal(await app('room'), chat, 'the board that opens is that of the chat');
	await until('both pictures are on it', async () => (await pictures(chat)).length === 2);
	assert.equal(new Set(await pictures(chat)).size, 2, 'each in a place of its own');
	assert.deepEqual(await pictures(room), [], 'the board of the room is as it was');
	const backToTheCall = async () => {
		await page.locator('.docked-bar').getByRole('button', { name: 'Open', exact: true }).click();
		await page.waitForFunction(() => document.querySelector('.call-stage video.tile-video.contain')?.readyState >= 2); // the screen shows again
	};
	await backToTheCall();
	await press(items[0]);
	await says(items[0], /going on the whiteboard now/, chat); // it lies open under the call
	await until('the third picture is on it', async () => (await pictures(chat)).length === 3);
	// Its chat is on the stage instead: a picture moves nobody away from the call.
	await page.evaluate(async () => (await import('/src/lib/workspaceNavigationState.ts')).selectWorkspaceView('messages'));
	await backToTheCall();
	for (const nth of [1, 2]) {
		await press(items[0]);
		await until(`picture ${nth} waits again`, async () => (await app('waiting')) === nth);
	}
	await says(items[0], /when you open that/, chat);
	// The server refuses the first of them. It says so, also while the next one goes up.
	await page.route('**/images', (upload) => upload.fulfill({ status: 413, json: { error: 'File too large' } }), { times: 1 });
	await Promise.all([page.getByText('is too large for a board').waitFor(), press(items[1])]);
	await until('the other one is on it', async () => (await pictures(chat)).length === 4);
	await callWalk(lab).reconnects(caller);
	assert.equal(await app('room'), chat, 'the same board after the connection broke');
	await caller.hangUp();
	await lab.ended(caller, callee);

	// A voice room shows its screens on another stage, and has a board like any other room. It always goes through the server.
	const route = (one, mode) => one.page.evaluate(async (mode) => { (await import('/src/lib/mediaRuntime.ts')).setCallTransportMode(mode); }, mode);
	const [voice, other] = await Promise.all(['Round table', 'Side table'].map(async (name) => (await lab.api('/channels', { token: account.token, body: { name, channel_type: 'voice' } })).body.id));
	await lab.api(`/channels/${voice}/join`, { token: callee.account.token, body: {} });
	for (const one of [caller, callee]) { await route(one, 'auto'); await one.call('joinVoiceChannel', voice); }
	await callee.call('startScreenShare');
	await caller.press('openChannelCallPanel');
	await page.waitForFunction(() => document.querySelector('.call-tiles video, .cstage-hero-item video')?.videoWidth > 0);
	await press(items[0]);
	await says(items[0], /Picture taken/, [chat, voice].join());
	// On a slow line it is still on its way when somebody opens yet another board, on the same canvas.
	let lineIsFree;
	const free = new Promise((resolve) => { lineIsFree = resolve; });
	await page.route('**/images', async (upload) => { await free; await upload.continue(); }, { times: 1 });
	const [onItsWay] = await Promise.all([page.waitForRequest('**/images'), press(items[1])]);
	await page.locator('.whiteboard-stage canvas').first().evaluate((canvas) => { canvas.dataset.first = ''; });
	await page.getByRole('button', { name: /^Side table/ }).first().hover();
	await page.getByRole('button', { name: 'Open Side table whiteboard' }).click();
	await until('the other board is open', async () => (await app('room')) === other);
	assert.equal(await page.locator('.whiteboard-stage canvas[data-first]').count(), 1, 'the same canvas');
	lineIsFree();
	await onItsWay.response();
	await caller.press('openChannelCallPanel');
	await press(items[1]);
	await until('the picture is on the board of the voice room', async () => (await pictures(voice)).length === 1);
	assert.deepEqual([(await pictures(other)).length, (await pictures(room)).length, (await pictures(chat)).length], [0, 0, 4], 'the other boards are as they were');
	for (const one of [caller, callee]) { await one.call('leaveVoiceChannel', voice); await route(one, mode); }
	await lab.ended(caller, callee);
	done.push('pictures of a shared screen, and the board of the call');
}

/** Nothing that uses this address and port gets through any more, as after leaving a network. */
async function newNetwork(caller, callee, { alsoServer = false } = {}) {
	await lab.connect(caller, callee);
	await callee.camera();
	await sees(caller, callee, flowing, { sound: true }, 'before the network changes');
	const ports = await callee.page.evaluate(async () => {
		const all = [...(await window.__peers.at(-1).getStats()).values()];
		return all.filter((item) => item.type === 'local-candidate').map((item) => item.port);
	});
	const rules = ports.flatMap((port) => ['--sport', '--dport'].map((side) => ['OUTPUT', '-p', 'udp', side, String(port), '-j', 'DROP']));
	for (const rule of rules) execFileSync('iptables', ['-I', ...rule]);
	try {
		// Another tab keeps both people present, as the old connection does until the server notices.
		if (alsoServer) for (const one of [caller, callee]) await one.page.evaluate(async () => { (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close(); });
		await caller.page.waitForFunction(() => window.__peers.at(-1).connectionState === 'disconnected');
		await caller.page.waitForFunction(() => window.__peers.at(-1).connectionState === 'connected');
		await sees(caller, callee, flowing, { sound: true }, 'after the network changed');
		await caller.camera();
		await sees(caller, callee, flowing, flowing, 'with a camera switched on after that');
	} finally { for (const rule of rules) execFileSync('iptables', ['-D', ...rule]); }
	await caller.hangUp();
	await lab.ended(caller, callee);
	done.push(`the network changed during the call${alsoServer ? ', and the connection to the server with it' : ''}`);
}

/** An older app keeps the last picture when a camera goes off, and when it placed the call it never asks for one. */
async function withOlderApp(caller, callee, olderPlaced) {
	await lab.connect(caller, callee);
	await callee.camera();
	if (!olderPlaced) await caller.sees(callee, flowing, 'from an older app that answered');
	await caller.camera();
	await sees(caller, callee, flowing, flowing, 'with an older app on one side');
	for (const one of [callee, caller]) {
		await one.camera();
		await one.camera();
		await sees(caller, callee, flowing, flowing, `with an older app, after ${one.name} switched the camera off and on`);
	}
	await caller.hangUp();
	await lab.ended(caller, callee);
	await bothAtOnceOlder(caller, callee, olderPlaced);
	done.push(olderPlaced ? 'an older app that placed the call' : 'an older app that answered');
}
async function bothAtOnceOlder(caller, callee, olderPlaced) {
	await lab.connect(caller, callee);
	await crossing([caller, callee], () => Promise.all([caller.camera(), callee.camera()]), olderPlaced ? [caller] : [caller, callee]);
	await sees(caller, callee, flowing, flowing, 'after both switched the camera on at the same moment, one with an older app');
	await caller.hangUp();
	await lab.ended(caller, callee);
}

try {
	const [ann, bob] = await Promise.all([lab.person('camera_ann', { relayOnly }), lab.person('camera_bob', { relayOnly })]);
	if (process.env.WABI_CALL_TEST_OLD_APP) {
		const old = await lab.person('camera_old', { old: true });
		await withOlderApp(ann, old, false);
		await withOlderApp(old, ann, true);
	} else {
		await cameras(ann, bob);
		await bothAtOnce(ann, bob);
		await screens(ann, bob);
		await boards(ann, bob);
		if (process.env.WABI_CALL_TEST_CUT_PATH === '1') {
			await newNetwork(ann, bob);
			const tabs = [await lab.person(ann.name, { account: ann.account }), await lab.person(bob.name, { account: bob.account })];
			await newNetwork(ann, bob, { alsoServer: true });
			for (const tab of tabs) await tab.context.close();
		}
	}
	console.log(`PASS: direct call pictures (${relayOnly ? 'through coturn' : mode})\n  - ${done.join('\n  - ')}`);
} finally { await lab.stop(); await relay?.stop(); }
