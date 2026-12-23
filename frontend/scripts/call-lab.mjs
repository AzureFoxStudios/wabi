// People in real calls: an empty server of its own, the app served by Vite, and one browser page per
// person with a made-up camera and microphone. Shared by the call checks.
// WABI_CALL_TEST_OLD_APP names the `frontend` folder of an older copy of the app (with its packages
// installed); a person opened with `old: true` then uses that one, against the same server.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { apiOf } from './signed-in-page.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const here = fileURLToPath(new URL('../', import.meta.url));

/** Asks again until `check` is true. For a check in a page that needs `await`: see until-true.test. */
export async function until(what, check, timeout = 30_000) {
	let last;
	for (const end = Date.now() + timeout; Date.now() < end;) {
		last = await check();
		if (last === true) return;
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	throw new Error(`Did not happen within ${timeout / 1000} s: ${what}${last === false ? '' : ` (last seen: ${JSON.stringify(last)})`}`);
}

async function serve() {
	const packages = await realpath(join(here, 'node_modules'));
	const vite = await createServer({ root: here, server: { host: '127.0.0.1', port: 0, open: false, fs: { allow: [dirname(here), packages] } } });
	await vite.listen();
	return { address: `http://127.0.0.1:${vite.httpServer.address().port}`, stop: () => vite.close() };
}

/** SvelteKit serves the folder it was started in, so the older app needs a process of its own. */
async function serveOld(root) {
	const packages = await realpath(join(root, 'node_modules'));
	const cache = await mkdtemp(join(tmpdir(), 'wabi-old-app-'));
	const program = `const { createServer } = await import('vite');
		const vite = await createServer({ logLevel: 'error', cacheDir: ${JSON.stringify(cache)}, server: { host: '127.0.0.1', port: 0, open: false, watch: null, fs: { allow: ${JSON.stringify([dirname(root), packages])} } } });
		await vite.listen(); console.log('address http://127.0.0.1:' + vite.httpServer.address().port);`;
	const child = spawn(process.execPath, ['--input-type=module', '-e', program], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
	const address = await new Promise((resolve, reject) => {
		child.stdout.on('data', (text) => { const found = /address (\S+)/.exec(text); if (found) resolve(found[1]); });
		child.once('exit', () => reject(new Error(`The older app in ${root} could not be served`)));
	});
	return { address, stop: async () => { child.kill(); await rm(cache, { recursive: true, force: true }); } };
}

/** `chromium` comes from the check itself: run-browser-checks.mjs finds the checks by that import. */
export async function startCallLab(chromium, { mode = 'p2p-only', env = {} } = {}) {
	const server = await emptyServer({ env });
	const api = apiOf(server.origin);
	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	const app = await serve();
	const oldRoot = process.env.WABI_CALL_TEST_OLD_APP;
	let oldApp, registering = Promise.resolve();
	const browser = await chromium.launch({
		headless: false,
		args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required'],
		executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined
	});

	async function person(name, { old = false, route = mode, account, guest = false, relayOnly = false } = {}) {
		if (old) {
			assert.ok(oldRoot, 'WABI_CALL_TEST_OLD_APP names no older copy of the app');
			oldApp ??= await serveOld(oldRoot);
		}
		// One after another: a new server refuses two first accounts at the same moment.
		account ??= await (registering = registering.catch(() => undefined).then(() => api.register(name)));
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
		await context.addInitScript(({ account, route, guest, relayOnly }) => {
			const scope = encodeURIComponent(account.origin);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			if (account.refresh) sessionStorage.setItem(`wabi_refresh_token:${scope}`, account.refresh);
			if (guest) sessionStorage.setItem(`wabi_temp_guest:${scope}`, '1');
			if (guest) sessionStorage.setItem(`wabi_guest_stays_until:${scope}`, String(Date.now() + 3_600_000));
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
			if (!localStorage.getItem('wabi_call_transport_mode')) localStorage.setItem('wabi_call_transport_mode', route);
			localStorage.setItem('notificationsEnabled', 'false');
			const Peer = RTCPeerConnection;
			window.__peers = [];
			window.RTCPeerConnection = class extends Peer {
				constructor(config, ...rest) { super(relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config, ...rest); window.__peers.push(this); }
				setConfiguration(config) { super.setConfiguration(relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config); }
			};
		}, { account, route, guest, relayOnly });
		const page = await context.newPage();
		page.setDefaultTimeout(30_000);
		page.setDefaultNavigationTimeout(90_000);
		const console = [];
		page.on('console', (message) => console.push(`${message.type()}: ${message.text()}`));
		page.on('pageerror', (error) => console.push(`pageerror: ${error.message}`));
		const stable = `user-${account.id}`;
		const me = {
			name, account, stable, page, context, console,
			async open() {
				await page.goto(old ? oldApp.address : app.address, { waitUntil: 'domcontentloaded' });
				await waitForAppShell(page, { timeout: 90_000 });
				await me.ready();
			},
			ready: () => until(`${name} is connected`, () => page.evaluate(async () =>
				(await import('/src/lib/socketConnection.ts')).getSocket()?.connected === true && (await import('/src/lib/groupAccess.ts')).groupMembership.ready())),
			/** One of the app's own call functions, with the live connection in front. */
			call: (action, ...args) => page.evaluate(async ({ action, args }) => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
				await (await import('/src/lib/calling.ts'))[action](socket, ...args);
			}, { action, args }),
			ring: (other, video = false) => me.call('startCall', other.stable, video, { scope: 'dm', displayName: other.name }),
			incoming: page.locator('.incoming-call-modal'),
			answer: () => me.incoming.getByRole('button', { name: 'Answer' }).click(),
			hangUp: () => me.call('endCall'),
			camera: () => me.call('toggleVideo'),
			state: () => page.evaluate(async () => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts');
				const outgoing = read(c.outgoingCall), incoming = read(c.incomingCall);
				return { inCall: read(c.isInCall), mode: read(c.callMode), notice: read(c.callOfflineNotice), session: read(c.activeCallSessionId),
					outgoing: outgoing?.status ?? null, incoming: incoming?.userId ?? null, videoOff: read(c.isVideoOff), muted: read(c.isMuted), deafened: read(c.isDeafened),
					sharing: read(c.isSharing), route: read(c.callTransportState).activeTransport, connection: read(c.connectionState),
					microphone: (read(c.localStream)?.getTracks() ?? []).filter((track) => track.readyState === 'live').length,
					others: read(c.activeCalls).map((call) => call.userId), shares: read(c.screenShares).map((share) => share.userId) };
			}),
			/** What this person gets from another one now: is a camera picture shown, does it move, is there sound. */
			gets: (other) => page.evaluate(async ({ id }) => {
				const read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
				const c = await import('/src/lib/calling.ts');
				const call = read(c.activeCalls).find((entry) => entry.userId === id);
				const share = read(c.screenShares).find((entry) => entry.userId === id);
				const look = async (stream) => {
					if (!stream?.getVideoTracks().length) return 0;
					const video = Object.assign(document.createElement('video'), { muted: true, srcObject: stream });
					void video.play().catch(() => undefined);
					await new Promise((resolve) => setTimeout(resolve, 900));
					const frames = video.getVideoPlaybackQuality().totalVideoFrames;
					video.srcObject = null;
					return frames;
				};
				const sound = async () => {
					let bytes = 0;
					for (const pc of window.__peers) if (pc.connectionState === 'connected') for (const item of (await pc.getStats()).values()) if (item.type === 'inbound-rtp' && item.kind === 'audio') bytes += item.totalAudioEnergy ?? 0;
					return bytes;
				};
				const before = await sound();
				const [camera, screen] = await Promise.all([look(call?.isVideoEnabled ? call.stream : null), look(share?.stream), new Promise((resolve) => setTimeout(resolve, 1300))]);
				// 'still': the app shows a camera picture that does not move.
				return { camera: camera > 3 ? 'moving' : call?.isVideoEnabled && call.stream.getVideoTracks().length ? 'still' : 'none', screen: screen > 1, sound: (await sound()) > before };
			}, { id: other.stable }),
			sees: (other, wanted, why = '', timeout = 20_000) => until(`${name} gets ${JSON.stringify(wanted)} from ${other.name}${why && `, ${why}`}`, async () => {
				const got = await me.gets(other);
				return Object.entries(wanted).every(([key, value]) => got[key] === value) || got;
			}, timeout)
		};
		await me.open();
		return me;
	}

	/** Two people in a connected direct call. */
	async function connect(caller, callee, video = false) {
		await caller.ring(callee, video);
		await callee.answer();
		await caller.sees(callee, { sound: true }, 'at the start');
		await callee.sees(caller, { sound: true }, 'at the start');
	}

	async function ended(...people) {
		for (const one of people) await until(`${one.name} is out of the call, with the microphone and camera off`, async () => {
			const now = await one.state();
			return (!now.inCall && !now.session && now.outgoing === null && now.microphone === 0) || now;
		});
	}

	return { server, api, browser, person, connect, ended,
		stop: async () => { await browser.close(); await app.stop(); await oldApp?.stop(); await server.stop(); } };
}
