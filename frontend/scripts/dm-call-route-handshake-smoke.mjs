// Two-account proof of the direct-call route handshake (src/lib/callRouteHandshake.ts).
// Disposable Authority and fake media only. Never point this at a live Authority.
//   WABI_CALL_TEST_BINARY=/path/to/wabi-server node scripts/dm-call-route-handshake-smoke.mjs
//
// Each scenario gives the two browsers a Call route setting, places a real 1:1 call through
// the UI's Answer button, and checks the route both ends are actually on:
//   1. Automatic + Automatic          -> direct (WebRTC), no relay session
//   2. Automatic + direct-only        -> direct in both directions (was a silent call when the
//                                         Automatic side placed it: it joined the relay alone)
//   3. Automatic + server-only        -> relay, and no peer connection is ever constructed
//   4. direct-only + server-only      -> refused with the same reason on both sides
//   5. Automatic + Automatic, direct blocked -> both fall back to the relay
//   6. a connected direct call loses its path -> one side falls back, the other follows the notice
//   7. a caller that sends no route offer (older app) -> the pre-handshake relay call
//   8. that older caller set to direct-only, calling a server-only device -> the server-only
//      device answers no direct offer and constructs no peer connection
//
// One machine and fake devices: this shows the two apps agree and switch. It is not proof of
// NAT traversal, TURN, or audio quality between two real networks.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { waitForAppShell } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const frontendRoot = fileURLToPath(new URL('../', import.meta.url));
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const dependencyRoot = await realpath(`${frontendRoot}/node_modules`).catch(() => frontendRoot);
const scratch = await mkdtemp('/tmp/wabi-dm-route-');
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const binary = process.env.WABI_CALL_TEST_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
const authority = spawn(binary, ['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)], {
	cwd: scratch,
	env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` },
	stdio: ['ignore', 'pipe', 'pipe']
});
const log = createWriteStream(`${scratch}/server.log`, { mode: 0o600 });
authority.stdout.pipe(log);
authority.stderr.pipe(log);
let vite;
let browser;
const contexts = [];
const MISMATCH = 'This call cannot connect: one of you allows only direct calls';
const SERVER_NOTICE = 'Direct connection unavailable. This call now goes through the server.';

async function api(path, body) {
	const response = await fetch(`${origin}${path}`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
	});
	const data = await response.json().catch(() => null);
	assert.equal(response.status, 200, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}

async function openAccount(account, app) {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		permissions: ['microphone', 'camera']
	});
	contexts.push(context);
	await context.addInitScript(({ serverUrl, login }) => {
		const scope = encodeURIComponent(serverUrl);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, login.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
		const smoke = window.__route = { peers: [], created: 0, connected: 0, remoteVideo: 0, encodes: 0, decodes: 0, blockDirect: false };
		const OriginalPeer = RTCPeerConnection;
		window.RTCPeerConnection = class extends OriginalPeer {
			constructor(config, ...rest) {
				// "Blocked" = relay-only candidates with no TURN server: nothing is
				// gathered, so the two browsers can never find a direct path.
				super(smoke.blockDirect ? { ...config, iceServers: [], iceTransportPolicy: 'relay' } : config, ...rest);
				smoke.created++;
				smoke.peers.push(this);
				this.addEventListener('connectionstatechange', () => {
					if (this.connectionState === 'connected') smoke.connected++;
				});
				this.addEventListener('track', event => {
					if (event.track.kind === 'video') smoke.remoteVideo++;
				});
			}
		};
		for (const [name, counter] of [['VideoEncoder', 'encodes'], ['VideoDecoder', 'decodes']]) {
			const MediaCodec = window[name];
			if (!MediaCodec) continue;
			const method = name === 'VideoEncoder' ? 'encode' : 'decode';
			const original = MediaCodec.prototype[method];
			MediaCodec.prototype[method] = function (...args) {
				smoke[counter]++;
				return original.apply(this, args);
			};
		}
	}, { serverUrl: origin, login: account });
	const page = await context.newPage();
	page.setDefaultTimeout(30000); page.setDefaultNavigationTimeout(90_000);
	await page.goto(app, { waitUntil: 'domcontentloaded' });
	await waitForAppShell(page);
	await waitForState(page, async () => (await import('/src/lib/socketConnection.ts')).getSocket()?.connected === true);
	await waitForState(page, async () => (await import('/src/lib/groupAccess.ts')).groupMembership.ready());
	return page;
}

/** Give a browser its Call route setting and a clean slate for the next scenario. */
async function prepare(page, mode, { blockDirect = false } = {}) {
	await page.evaluate(async ({ mode, blockDirect }) => {
		localStorage.setItem('wabi_call_transport_mode', mode);
		Object.assign(window.__route, { peers: [], created: 0, connected: 0, remoteVideo: 0, encodes: 0, decodes: 0, blockDirect, notices: [] });
		const { callOfflineNotice, voiceChannelNotice } = await import('/src/lib/calling.ts');
		callOfflineNotice.set(null);
		// In-call notices are shown for a couple of seconds; keep every one that appeared.
		if (!window.__route.watchingNotices) {
			window.__route.watchingNotices = true;
			voiceChannelNotice.subscribe(notice => { if (notice?.text) window.__route.notices.push(notice.text); });
		}
	}, { mode, blockDirect });
}

/** What this browser's call is really doing, read from the same stores the UI reads. */
async function routeState(page, peerId) {
	return page.evaluate(async peerId => {
		const read = store => { let value; store.subscribe(next => { value = next; })(); return value; };
		const call = await import('/src/lib/calling.ts');
		const { callSessionManager } = await import('/src/lib/callSessionManager.ts');
		const { wabidbTransportLive } = await import('/src/lib/callingWabidb.ts');
		const transport = read(call.callTransportState);
		return {
			inCall: read(call.isInCall), mode: read(call.callMode), outgoing: read(call.outgoingCall),
			incoming: read(call.incomingCall), notice: read(call.callOfflineNotice),
			notices: [...window.__route.notices],
			route: transport.activeTransport, isFallback: transport.isFallback, reason: transport.reason,
			session: callSessionManager.get(`direct:${peerId}`)?.transport ?? null,
			relayLive: wabidbTransportLive(),
			peers: window.__route.created, connected: window.__route.connected,
			openPeers: window.__route.peers.filter(pc => pc.connectionState !== 'closed').length,
			remoteVideo: window.__route.remoteVideo, encodes: window.__route.encodes, decodes: window.__route.decodes
		};
	}, peerId);
}

async function waitRoute(page, peerId, predicate, what, timeout = 30000) {
	const deadline = Date.now() + timeout;
	let state;
	while (Date.now() < deadline) {
		state = await routeState(page, peerId);
		if (predicate(state)) return state;
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	throw new Error(`${what}: timed out. Last state: ${JSON.stringify(state)}`);
}

async function startCall(caller, targetId, video) {
	await caller.evaluate(async ({ targetId, video }) => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { startCall } = await import('/src/lib/calling.ts');
		await startCall(getSocket(), targetId, video, { scope: 'dm', displayName: 'route_bob' });
	}, { targetId, video });
}

async function answer(callee) {
	await callee.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' }).click();
}

async function hangUp(caller, callee, ids) {
	await caller.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const { endCall } = await import('/src/lib/calling.ts');
		endCall(getSocket());
	});
	await waitRoute(caller, ids.bob, state => !state.inCall && !state.relayLive, 'caller leaves the call');
	await waitRoute(callee, ids.alice, state => !state.inCall && !state.relayLive, 'callee leaves the call');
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
	const alice = await api('/api/auth/register', { username: 'route_alice', password: 'Local-only-call-9825!' });
	const bob = await api('/api/auth/register', { username: 'route_bob', password: 'Local-only-call-9825!' });
	const ids = { alice: `user-${alice.user.id}`, bob: `user-${bob.user.id}` };
	process.env.VITE_SOCKET_URL = origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: frontendRoot, cacheDir: `${scratch}/vite-cache`, logLevel: 'error', server: {
		host: '127.0.0.1', port: 0, open: false, fs: { allow: [projectRoot, dependencyRoot] }
	} });
	await vite.listen();
	const app = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false,
		args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
		...(process.env.WABI_SMOKE_CHROMIUM_PATH ? { executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH } : {})
	});
	const caller = await openAccount(alice, app);
	const callee = await openAccount(bob, app);
	const passed = [];

	// 1. Two Automatic devices agree on direct: a peer connection carries the call and no
	//    relay session exists. Video proves media crosses, not just that ICE connected.
	await prepare(caller, 'auto');
	await prepare(callee, 'auto');
	await startCall(caller, ids.bob, true);
	await answer(callee);
	for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
		const state = await waitRoute(page, peer, s => s.inCall && s.connected > 0 && s.remoteVideo > 0 && s.session === 'p2p',
			`Automatic + Automatic: ${who} connects directly`);
		assert.equal(state.route, 'p2p', `${who} badge names the direct route`);
		assert.equal(state.isFallback, false, `${who} is on its first-choice route`);
		assert.equal(state.relayLive, false, `${who} has no relay session during a direct call`);
		assert.equal(state.encodes, 0, `${who} sends no relay video during a direct call`);
	}
	await hangUp(caller, callee, ids);
	passed.push('Automatic + Automatic -> direct');

	// 2. Direct-only on either side: the Automatic side follows it onto the direct route instead
	//    of joining the relay by itself. Before the handshake, an Automatic caller and a
	//    direct-only callee ended up on different routes and heard nothing.
	for (const [callerMode, calleeMode] of [['auto', 'p2p-only'], ['p2p-only', 'auto']]) {
		await prepare(caller, callerMode);
		await prepare(callee, calleeMode);
		await startCall(caller, ids.bob, true);
		await answer(callee);
		for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
			const state = await waitRoute(page, peer, s => s.inCall && s.connected > 0 && s.remoteVideo > 0 && s.session === 'p2p',
				`${callerMode} + ${calleeMode}: ${who} connects directly`);
			assert.equal(state.route, 'p2p', `${who} badge names the direct route`);
			assert.equal(state.relayLive, false, `${callerMode} + ${calleeMode}: ${who} joined the relay in a direct-only call`);
		}
		await hangUp(caller, callee, ids);
	}
	passed.push('Automatic + direct-only -> direct');

	// 3. Server-only on one side keeps the whole call on the relay, in both directions, and
	//    neither browser ever constructs a peer connection (so no network address is offered).
	for (const [callerMode, calleeMode] of [['auto', 'wabidb'], ['wabidb', 'auto']]) {
		await prepare(caller, callerMode);
		await prepare(callee, calleeMode);
		await startCall(caller, ids.bob, true);
		await answer(callee);
		for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
			const state = await waitRoute(page, peer, s => s.inCall && s.relayLive && s.session === 'wabidb' && s.encodes > 0 && s.decodes > 0,
				`${callerMode} + ${calleeMode}: ${who} sends and receives relay video`);
			assert.equal(state.route, 'wabidb', `${who} badge names the server route`);
			assert.equal(state.isFallback, false, `${who}: the server is the agreed route, not a fallback`);
			assert.equal(state.peers, 0, `${callerMode} + ${calleeMode}: ${who} constructed a peer connection in a server-only call`);
		}
		await hangUp(caller, callee, ids);
	}
	passed.push('Automatic + server-only -> relay, no peer connection');

	// 4. Direct-only meets server-only: no route satisfies both explicit choices, so the call
	//    is refused when answered and both people are told why. No media route is opened.
	await prepare(caller, 'p2p-only');
	await prepare(callee, 'wabidb');
	await startCall(caller, ids.bob, false);
	await answer(callee);
	for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
		const state = await waitRoute(page, peer, s => !s.outgoing && !s.incoming && typeof s.notice === 'string' && s.notice.includes(MISMATCH),
			`direct-only + server-only: ${who} is told why`);
		assert.equal(state.relayLive, false, `${who} joined no relay for a refused call`);
		assert.equal(state.peers, 0, `${who} constructed no peer connection for a refused call`);
		assert.equal(state.session, null, `${who} has no call session for a refused call`);
	}
	await caller.locator('.call-offline-banner').getByText(MISMATCH).waitFor();
	await waitRoute(caller, ids.bob, s => !s.inCall, 'caller is not left in a call after a refusal');
	passed.push('direct-only + server-only -> refused with a reason');

	// 5. Two Automatic devices that cannot reach each other directly: both give up on direct
	//    after the deadline and continue the same call, camera included, through the relay.
	await prepare(caller, 'auto', { blockDirect: true });
	await prepare(callee, 'auto', { blockDirect: true });
	await startCall(caller, ids.bob, true);
	await answer(callee);
	for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
		const state = await waitRoute(page, peer, s => s.inCall && s.relayLive && s.session === 'wabidb' && s.encodes > 0 && s.decodes > 0,
			`blocked direct: ${who} falls back to relay video`, 45000);
		assert.equal(state.route, 'wabidb', `${who} badge names the server route after the fallback`);
		assert.equal(state.isFallback, true, `${who} badge says this is a fallback`);
		assert.equal(state.connected, 0, `${who} never had a direct connection`);
		assert.equal(state.openPeers, 0, `${who} closed its failed direct attempt`);
		assert.ok(state.notices.includes(SERVER_NOTICE), `${who} is told the call moved to the server: ${JSON.stringify(state.notices)}`);
	}
	await hangUp(caller, callee, ids);
	passed.push('Automatic + Automatic, direct blocked -> relay fallback');

	// 6. A connected direct call loses its path. Closing the caller's peer connection fires no
	//    event on the caller, so only the callee can notice; the caller can reach the relay
	//    only by following the callee's call-route-change notice.
	await prepare(caller, 'auto');
	await prepare(callee, 'auto');
	await startCall(caller, ids.bob, false);
	await answer(callee);
	await waitRoute(caller, ids.bob, s => s.inCall && s.connected > 0 && s.session === 'p2p', 'mid-call loss: caller starts direct');
	await waitRoute(callee, ids.alice, s => s.inCall && s.connected > 0 && s.session === 'p2p', 'mid-call loss: callee starts direct');
	await caller.evaluate(() => { for (const pc of window.__route.peers) pc.close(); });
	for (const [page, peer, who] of [[callee, ids.alice, 'callee'], [caller, ids.bob, 'caller']]) {
		const state = await waitRoute(page, peer, s => s.inCall && s.relayLive && s.session === 'wabidb' && s.route === 'wabidb',
			`mid-call loss: ${who} continues through the relay`, 60000);
		assert.equal(state.isFallback, true, `${who} badge says this is a fallback`);
		assert.ok(state.notices.includes(SERVER_NOTICE), `${who} is told the call moved to the server: ${JSON.stringify(state.notices)}`);
	}
	await hangUp(caller, callee, ids);
	passed.push('direct call loses its path -> both continue through the relay');

	// 7. A caller whose app sends no route offer (an older build). The answering app must not
	//    invent a plan: both connect the pre-handshake way, which for Automatic is the relay.
	await prepare(caller, 'auto');
	await prepare(callee, 'auto');
	await caller.evaluate(async () => {
		const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
		const emit = socket.emit.bind(socket);
		window.__route.restoreEmit = () => { socket.emit = emit; };
		socket.emit = (event, data, ...rest) => {
			if (event === 'call-initiate' && data && 'routes' in data) {
				const { routes: _routes, ...withoutRoutes } = data;
				return emit(event, withoutRoutes, ...rest);
			}
			return emit(event, data, ...rest);
		};
	});
	await startCall(caller, ids.bob, true);
	await answer(callee);
	for (const [page, peer, who] of [[caller, ids.bob, 'caller'], [callee, ids.alice, 'callee']]) {
		const state = await waitRoute(page, peer, s => s.inCall && s.relayLive && s.session === 'wabidb' && s.encodes > 0 && s.decodes > 0,
			`no route offer: ${who} gets the pre-handshake relay call`);
		assert.equal(state.route, 'wabidb', `${who} badge names the server route`);
	}
	await hangUp(caller, callee, ids);
	passed.push('caller without a route offer -> pre-handshake relay call');

	// 8. The same older caller, set to direct-only, calls a server-only device. With no
	//    handshake nothing refuses the call up front, so the server-only device's own setting
	//    has to hold: it must not answer the direct offer, and it says why.
	await prepare(caller, 'p2p-only');
	await prepare(callee, 'wabidb');
	await startCall(caller, ids.bob, false);
	await answer(callee);
	await waitRoute(caller, ids.bob, s => s.inCall && s.peers > 0, 'older direct-only caller sends its direct offer');
	const guarded = await waitRoute(callee, ids.alice,
		s => s.inCall && s.notices.some(text => text.includes('your Call route is Through this server only')),
		'server-only device says it ignored the direct offer');
	assert.equal(guarded.peers, 0, 'server-only device constructed a peer connection for an un-negotiated call');
	assert.equal((await routeState(caller, ids.bob)).connected, 0, 'no direct connection formed');
	await hangUp(caller, callee, ids);
	await caller.evaluate(() => window.__route.restoreEmit());
	passed.push('older direct-only caller + server-only device -> no direct connection');

	console.log(`PASS: direct-call route handshake, ${passed.length} scenarios:\n  - ${passed.join('\n  - ')}\nArtifacts: ${scratch}`);
} finally {
	for (const context of contexts) await context.close().catch(() => {});
	await browser?.close();
	await vite?.close();
	if (authority.exitCode === null && authority.signalCode === null) {
		authority.kill('SIGTERM');
		await new Promise(resolve => authority.once('exit', resolve));
	}
	log.end();
}
