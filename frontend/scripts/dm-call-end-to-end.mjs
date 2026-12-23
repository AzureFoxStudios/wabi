// Disposable two-account call smoke. Never point this at a live Authority.
// WABI_CALL_TEST_BINARY=/path/to/wabi-server node scripts/dm-call-end-to-end.mjs
// WABI_CALL_TEST_THROUGH_RELAY=1 lets both apps connect only through a coturn started here, with
// the passwords this server hands out, while the caller's computer clock is five hours ahead.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { waitForAppShell } from './smoke-shell.mjs';
import { coturnVersion, SKIPPED, SKIP_TEXT, startCoturn } from '../../scripts/lib/local-coturn.mjs';

const frontendRoot = fileURLToPath(new URL('../', import.meta.url));
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const dependencyRoot = await realpath(`${frontendRoot}/node_modules`).catch(() => frontendRoot);
const scratch = await mkdtemp('/tmp/wabi-dm-call-');
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const binary = process.env.WABI_CALL_TEST_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
const transportMode = process.env.WABI_CALL_TEST_TRANSPORT || 'p2p-only';
// Both accounts use the same Call route here. Two direct-only or two Automatic devices agree
// on a direct 1:1 call (src/lib/callRouteHandshake.ts); only an explicit server route keeps it
// on the relay. Mixed settings and the relay fallback are in dm-call-route-handshake-smoke.mjs.
const directDm = transportMode === 'p2p-only' || transportMode === 'auto';
const throughRelay = process.env.WABI_CALL_TEST_THROUGH_RELAY === '1';
if (throughRelay) assert.equal(transportMode, 'p2p-only', 'only a direct call uses coturn');
if (throughRelay && !coturnVersion()) { console.error(SKIP_TEXT); process.exit(SKIPPED); }
const relay = throughRelay ? await startCoturn() : null;
const authority = spawn(binary, ['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)], {
	cwd: scratch,
	env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs`,
		...(relay ? { WABI_TURN_ENABLED: 'true', WABI_TURN_URI: `turn:${relay.host}:${relay.port}`, TURN_HMAC_KEY: relay.secret } : {}) },
	stdio: ['ignore', 'pipe', 'pipe']
});
const log = createWriteStream(`${scratch}/server.log`, { mode: 0o600 });
authority.stdout.pipe(log);
authority.stderr.pipe(log);
let vite;
let browser;
const contexts = [];

/** For a check that is async: page.waitForFunction takes its promise for a yes. */
async function until(page, check, arg) {
	for (const end = Date.now() + 30_000; !(await page.evaluate(check, arg));) {
		if (Date.now() > end) throw new Error('Timeout: a condition in the page did not come true within 30 s');
		await page.waitForTimeout(200);
	}
}

async function api(path, body) {
	const response = await fetch(`${origin}${path}`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
	});
	const data = await response.json().catch(() => null);
	assert.equal(response.status, 200, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}

async function openAccount(account, app, clockAheadMs = 0) {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		permissions: ['microphone', 'camera']
	});
	contexts.push(context);
	await context.addInitScript(({ serverUrl, login, mode, relayOnly, clockAheadMs }) => {
		if (clockAheadMs) { const now = Date.now.bind(Date); Date.now = () => now() + clockAheadMs; }
		const scope = encodeURIComponent(serverUrl);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, login.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
		localStorage.setItem('wabi_call_transport_mode', mode);
		localStorage.setItem('notificationsEnabled', 'false');
		window.__callSmokeOffers = 0;
		window.__callSmokePeerConnected = 0;
		window.__callSmokeRemoteVideo = 0;
		window.__callSmokeVideoEncodes = 0;
		window.__callSmokeVideoDecodes = 0;
		const OriginalPeer = RTCPeerConnection;
		window.RTCPeerConnection = class extends OriginalPeer {
			constructor(...args) {
				super(...(relayOnly ? [{ ...args[0], iceTransportPolicy: 'relay' }] : args));
				(window.__callSmokePeers ??= []).push(this);
				this.addEventListener('connectionstatechange', () => {
					if (this.connectionState === 'connected') window.__callSmokePeerConnected++;
				});
				this.addEventListener('track', event => {
					if (event.track.kind === 'video') window.__callSmokeRemoteVideo++;
				});
			}
		};
		const originalOffer = RTCPeerConnection.prototype.createOffer;
		RTCPeerConnection.prototype.createOffer = function (...args) {
			window.__callSmokeOffers++;
			return originalOffer.apply(this, args);
		};
		for (const [name, counter] of [['VideoEncoder', '__callSmokeVideoEncodes'], ['VideoDecoder', '__callSmokeVideoDecodes']]) {
			const MediaCodec = window[name];
			if (!MediaCodec) continue;
			const method = name === 'VideoEncoder' ? 'encode' : 'decode';
			const original = MediaCodec.prototype[method];
			MediaCodec.prototype[method] = function (...args) {
				window[counter]++;
				return original.apply(this, args);
			};
		}
	}, { serverUrl: origin, login: account, mode: transportMode, relayOnly: throughRelay, clockAheadMs });
	const page = await context.newPage();
	page.setDefaultTimeout(30000); page.setDefaultNavigationTimeout(90_000);
	await page.goto(app, { waitUntil: 'domcontentloaded' });
	await waitForAppShell(page);
	await until(page, async () => (await import('/src/lib/socketConnection.ts')).getSocket()?.connected === true);
	await until(page, async () => (await import('/src/lib/groupAccess.ts')).groupMembership.ready());
	return page;
}

async function callState(page) {
	return page.evaluate(async () => {
		const read = store => { let value; store.subscribe(next => { value = next; })(); return value; };
		const { isInCall, outgoingCall, callMode, callOfflineNotice, activeCallSessionId } = await import('/src/lib/calling.ts');
		return { inCall: read(isInCall), outgoing: read(outgoingCall), mode: read(callMode),
			notice: read(callOfflineNotice), session: read(activeCallSessionId) };
	});
}

try {
	let ready = false;
	for (let attempt = 0; attempt < 150; attempt++) {
		if (authority.exitCode !== null) throw new Error(`Authority exited; inspect ${scratch}/server.log`);
		try { ready = (await fetch(`${origin}/readyz`)).ok; } catch { /* still booting */ }
		if (ready) break;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(ready, 'disposable Authority ready');
	const alice = await api('/api/auth/register', { username: 'call_alice', password: 'Local-only-call-9825!' });
	const bob = await api('/api/auth/register', { username: 'call_bob', password: 'Local-only-call-9825!' });
	process.env.VITE_SOCKET_URL = origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: frontendRoot, cacheDir: `${scratch}/vite-cache`, server: {
		host: '127.0.0.1', port: 0, open: false, fs: { allow: [projectRoot, dependencyRoot] }
	} });
	await vite.listen();
	const app = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false,
		args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
		...(process.env.WABI_SMOKE_CHROMIUM_PATH ? { executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH } : {})
	});
	const caller = await openAccount(alice, app, throughRelay ? 5 * 3600_000 : 0);
	if (process.env.WABI_CALL_TEST_SKIP_OFFLINE !== '1') {
	await caller.evaluate(async targetId => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { startCall } = await import('/src/lib/calling.ts');
		await startCall(getSocket(), targetId, false, { scope: 'dm', displayName: 'call_bob' });
	}, `user-${bob.user.id}`);
	await caller.locator('.incoming-call-modal .call-type').getByText('Ringing · waiting for an answer').waitFor();
	assert.equal((await callState(caller)).outgoing?.status, 'ringing', 'offline DM remains visibly ringing');
	await caller.locator('.call-offline-banner').getByText('No answer from call_bob').waitFor({ timeout: 35_000 });
	assert.equal((await callState(caller)).outgoing, null, 'unanswered DM leaves ringing state');
	}

	const callee = await openAccount(bob, app);
	await callee.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		getSocket().emit('set-presence', { presence: 'invisible' });
	});
	await caller.evaluate(async targetId => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { startCall } = await import('/src/lib/calling.ts');
		await startCall(getSocket(), targetId, true, { scope: 'dm', displayName: 'call_bob' });
	}, `user-${bob.user.id}`);
	await callee.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' }).waitFor();
	await callee.locator('.incoming-call-modal').getByText('Video').waitFor();
	await callee.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' }).click();
	await until(caller, async () => {
		let value; (await import('/src/lib/calling.ts')).isInCall.subscribe(next => { value = next; })();
		return value;
	});
	await until(callee, async () => {
		let value; (await import('/src/lib/calling.ts')).isInCall.subscribe(next => { value = next; })();
		return value;
	});
	if (directDm) {
		await caller.waitForFunction(() => window.__callSmokeOffers > 0);
		await caller.waitForFunction(() => window.__callSmokePeerConnected > 0);
		await callee.waitForFunction(() => window.__callSmokePeerConnected > 0);
		await caller.waitForFunction(() => window.__callSmokeRemoteVideo > 0);
		await callee.waitForFunction(() => window.__callSmokeRemoteVideo > 0);
	} else {
		await caller.waitForFunction(() => window.__callSmokeVideoEncodes > 0);
		await callee.waitForFunction(() => window.__callSmokeVideoEncodes > 0);
		await caller.waitForFunction(() => window.__callSmokeVideoDecodes > 0);
		await callee.waitForFunction(() => window.__callSmokeVideoDecodes > 0);
	}
	if (throughRelay) {
		for (const [page, id] of [[caller, alice.user.id], [callee, bob.user.id]]) {
			const seen = await page.evaluate(async () => {
				const pc = window.__callSmokePeers.at(-1);
				const all = [...(await pc.getStats()).values()];
				const pair = all.find(item => item.id === all.find(item => item.selectedCandidatePairId)?.selectedCandidatePairId);
				const server = pc.getConfiguration().iceServers.find(item => item.username);
				return { kinds: [pair.localCandidateId, pair.remoteCandidateId].map(id => all.find(item => item.id === id).candidateType), username: server.username };
			});
			assert.deepEqual(seen.kinds, ['relay', 'relay'], 'the call runs through coturn');
			const [end, user] = seen.username.split(':').map(Number);
			assert.equal(user, id);
			assert.ok(end - Date.now() / 1000 > 6900 && end - Date.now() / 1000 <= 7200, 'the password lasts two hours');
		}
		console.log(`through coturn ${coturnVersion()}: both sides connected with this server's passwords, the caller's clock five hours ahead`);
	}
	assert.equal((await callState(caller)).mode, 'direct');
	assert.equal((await callState(callee)).mode, 'direct');
	await caller.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { endCall } = await import('/src/lib/calling.ts');
		endCall(getSocket());
	});
	await until(callee, async () => {
		let value; (await import('/src/lib/calling.ts')).isInCall.subscribe(next => { value = next; })();
		return !value;
	});
	for (const page of [caller, callee]) {
		await page.evaluate(() => {
			window.__callSmokeVideoEncodes = 0;
			window.__callSmokeVideoDecodes = 0;
		});
	}

	if (directDm) {
		// Both switch the camera on at the same moment, then the answering side alone: the sound goes on.
		await caller.evaluate(async targetId => {
			window.__callSmokePeerConnected = 0;
			const { getSocket } = await import('/src/lib/socketConnection.ts');
			await (await import('/src/lib/calling.ts')).startCall(getSocket(), targetId, false, { scope: 'dm', displayName: 'call_bob' });
		}, `user-${bob.user.id}`);
		await callee.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' }).click();
		await caller.waitForFunction(() => window.__callSmokePeerConnected > 0);
		const toggle = page => page.evaluate(async () => {
			const { getSocket } = await import('/src/lib/socketConnection.ts');
			await (await import('/src/lib/calling.ts')).toggleVideo(getSocket());
		});
		const soundGoesOn = async why => {
			for (const page of [caller, callee]) {
				await until(page, async () => {
					let packets = 0;
					for (const pc of window.__callSmokePeers) if (pc.connectionState === 'connected') for (const item of (await pc.getStats()).values()) if (item.type === 'inbound-rtp' && item.kind === 'audio') packets += item.packetsReceived;
					window.__callSmokeSound ??= packets;
					if (packets < window.__callSmokeSound) window.__callSmokeSound = packets;
					return packets > window.__callSmokeSound + 100;
				}).catch(() => { throw new Error(`no sound: ${why}`); });
				await page.evaluate(() => { delete window.__callSmokeSound; });
			}
		};
		await soundGoesOn('at the start');
		// Each offer is held until both are made, so that they cross however fast the computer is.
		for (const page of [caller, callee]) await page.evaluate(async () => {
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			const emit = socket.emit;
			const held = [];
			socket.emit = function (event, ...rest) { if (event !== 'call-offer') return emit.call(this, event, ...rest); held.push(rest); return this; };
			window.__callSmokeHeldOffers = held;
			window.__callSmokeReleaseOffers = () => { socket.emit = emit; for (const rest of held) socket.emit('call-offer', ...rest); };
		});
		await Promise.all([toggle(caller), toggle(callee)]);
		for (const page of [caller, callee]) await page.waitForFunction(() => window.__callSmokeHeldOffers.length > 0);
		await Promise.all([caller, callee].map(page => page.evaluate(() => window.__callSmokeReleaseOffers())));
		await caller.waitForTimeout(3000);
		await soundGoesOn('after both switched the camera on');
		await toggle(callee); await toggle(callee);
		await caller.waitForTimeout(3000);
		await soundGoesOn('after the answering side switched it off and on');
		await caller.evaluate(async () => {
			const { getSocket } = await import('/src/lib/socketConnection.ts');
			(await import('/src/lib/calling.ts')).endCall(getSocket());
		});
		await until(callee, async () => {
			let value; (await import('/src/lib/calling.ts')).isInCall.subscribe(next => { value = next; })();
			return !value;
		});
	}

	const group = await caller.evaluate(async targetId => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const socket = getSocket();
		const requestId = crypto.randomUUID();
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('group creation timed out')), 10000);
			const result = row => {
				if (row.requestId !== requestId) return;
				clearTimeout(timer); socket.off('group-operation-result', result);
				if (row.ok) resolve(row); else reject(new Error(row.message || 'group creation failed'));
			};
			socket.on('group-operation-result', result);
			socket.emit('create-group', { requestId, groupName: 'Call proof group', userIds: [targetId] });
		});
	}, `user-${bob.user.id}`);
	for (const page of [caller, callee]) {
		await until(page, async id => {
			const { channels } = await import('/src/lib/channelStore.ts');
			let value; channels.subscribe(next => { value = next; })();
			return value?.some(channel => channel.id === id);
		}, group.channelId);
	}
	await caller.evaluate(async ({ id, targetId }) => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { startGroupCall } = await import('/src/lib/calling.ts');
		await startGroupCall(getSocket(), id, 'Call proof group', true,
			{ invitees: [{ stableUserId: targetId, username: 'call_bob' }] });
	}, { id: group.channelId, targetId: `user-${bob.user.id}` });
	await caller.locator('.incoming-call-modal .call-type').getByText('Ringing · waiting for an answer').waitFor();
	await callee.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' }).click();
	await until(caller, async () => {
		const call = await import('/src/lib/calling.ts');
		let inCall, mode;
		call.isInCall.subscribe(next => { inCall = next; })();
		call.callMode.subscribe(next => { mode = next; })();
		return inCall && mode === 'group';
	});
	await until(callee, async () => {
		const call = await import('/src/lib/calling.ts');
		let inCall, mode;
		call.isInCall.subscribe(next => { inCall = next; })();
		call.callMode.subscribe(next => { mode = next; })();
		return inCall && mode === 'group';
	});
	if (transportMode !== 'p2p-only') {
		await caller.waitForFunction(() => window.__callSmokeVideoEncodes > 0);
		await callee.waitForFunction(() => window.__callSmokeVideoEncodes > 0);
		await caller.waitForFunction(() => window.__callSmokeVideoDecodes > 0);
		await callee.waitForFunction(() => window.__callSmokeVideoDecodes > 0);
	}
	await caller.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { endCall } = await import('/src/lib/calling.ts');
		endCall(getSocket());
	});
	console.log(`PASS: ${transportMode} browser UI and fake-media DM answer/video transport, live group video answer${process.env.WABI_CALL_TEST_SKIP_OFFLINE === '1' ? '' : ', offline ringing/no-answer'}. Artifacts: ${scratch}`);
} finally {
	for (const context of contexts) await context.close().catch(() => {});
	await browser?.close();
	await vite?.close();
	authority.kill('SIGTERM');
	await new Promise(resolve => authority.once('exit', resolve));
	log.end();
	await relay?.stop();
}
