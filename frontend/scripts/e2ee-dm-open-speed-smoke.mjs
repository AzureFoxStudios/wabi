// Opening an encrypted DM: fast, never a raw envelope on screen, no nagging (owner report
// 2026-12-03: "the encryption just floods the screen", "15 seconds or more to decrypt").
// Disposable Authority and data directory only. Never point this at a live Authority.
//   WABI_DM_TEST_BINARY=/path/to/wabi-server node scripts/e2ee-dm-open-speed-smoke.mjs
//
// 1. Alice sends 40 encrypted messages to Bob; Bob's app has read them once (keys pinned and
//    cached on his device, as after normal use).
// 2. Bob reopens the app with every /api/e2ee/channels request slowed by 300 ms, as on a remote
//    server. From the first frame a watcher records any raw "wabi-e2ee-v1:" text in the page.
//    It measures the time to show all 40 messages and counts room-status requests.
// 3. The room-status endpoint starts failing (429). Focus, reconnect-style rechecks and the
//    poll must not bring back "Couldn't check who can read this conversation"; the composer stays.
//
// Prints a MEASURE line before asserting, so the same script can be run against older code to
// compare. One machine, headful Chromium; latency is simulated, not a real network.
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { openDmConversation, waitForAppShell } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const MESSAGES = 40;
const LATENCY_MS = 300;
const frontendRoot = fileURLToPath(new URL('../', import.meta.url));
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const dependencyRoot = await realpath(`${frontendRoot}/node_modules`).catch(() => frontendRoot);
const scratch = await mkdtemp('/tmp/wabi-e2ee-open-');
const listener = net.createServer();
await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const binary = process.env.WABI_DM_TEST_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
const serverLog = [];
const server = spawn(binary, ['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)], {
	cwd: scratch, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` }, stdio: ['ignore', 'pipe', 'pipe']
});
server.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
server.stderr.on('data', (chunk) => serverLog.push(String(chunk)));
const sockets = [];
let vite;
let browser;

function event(socket, name, predicate = () => true, timeoutMs = 30000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { socket.off(name, receive); reject(new Error(`Timed out waiting for ${name}`)); }, timeoutMs);
		const receive = (payload) => {
			if (!predicate(payload)) return;
			clearTimeout(timer);
			socket.off(name, receive);
			resolve(payload);
		};
		socket.on(name, receive);
	});
}

async function api(path, method, body, token) {
	const response = await fetch(`${origin}${path}`, {
		method,
		headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
		...(body ? { body: JSON.stringify(body) } : {})
	});
	const data = await response.json().catch(() => null);
	assert.equal(response.status, 200, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}

const text = (i) => `speed check message ${String(i).padStart(2, '0')}`;

try {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (server.exitCode !== null) throw new Error(`Authority exited: ${serverLog.slice(-20).join('')}`);
		try { if ((await fetch(`${origin}/readyz`)).ok) break; } catch { /* booting */ }
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const alice = await api('/api/auth/register', 'POST', { username: 'speed_alice', password: 'Disposable-speed-9825!' });
	const bob = await api('/api/auth/register', 'POST', { username: 'speed_bob', password: 'Disposable-speed-9825!' });
	const aliceSocket = io(origin, { autoConnect: false, reconnection: false, transports: ['websocket'], auth: { token: alice.accessToken } });
	sockets.push(aliceSocket);
	const initialized = event(aliceSocket, 'init');
	aliceSocket.on('connect', () => aliceSocket.emit('join', alice.user.username));
	aliceSocket.connect();
	await initialized;

	process.env.VITE_SOCKET_URL = origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: frontendRoot, cacheDir: `${scratch}/vite-cache`, logLevel: 'error', server: {
		host: '127.0.0.1', port: 0, open: false, fs: { allow: [projectRoot, dependencyRoot] }
	} });
	await vite.listen();
	const app = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false, ...(process.env.WABI_SMOKE_CHROMIUM_PATH ? { executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH } : {}) });

	async function openApp(account) {
		const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
		await context.addInitScript(({ serverUrl, login }) => {
			const scope = encodeURIComponent(serverUrl);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, login.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
			// From the first frame: remember whether raw envelope text ever reaches the page.
			window.__sawEnvelope = [];
			const look = () => {
				const body = document.body;
				if (!body) return;
				const found = body.innerText.includes('wabi-e2ee-v1:');
				if (found && window.__sawEnvelope.length < 5) window.__sawEnvelope.push(performance.now());
			};
			new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
		}, { serverUrl: origin, login: account });
		const page = await context.newPage();
		page.setDefaultTimeout(60000); page.setDefaultNavigationTimeout(90_000);
		await page.goto(app, { waitUntil: 'domcontentloaded' });
		await waitForAppShell(page);
		return { context, page };
	}

	const aliceApp = await openApp(alice);
	const bobApp = await openApp(bob);
	for (const account of [alice, bob]) {
		let registered = false;
		for (let attempt = 0; attempt < 100 && !registered; attempt++) {
			registered = (await api('/api/e2ee/devices', 'GET', null, account.accessToken)).devices.length > 0;
			if (!registered) await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.ok(registered, `${account.user.username} registered a device`);
	}
	const created = event(aliceSocket, 'dm-created', (row) => row.otherUser?.id === `user-${bob.user.id}`);
	aliceSocket.emit('create-dm', { targetUserId: `user-${bob.user.id}` });
	const dm = await created;
	for (const { page } of [aliceApp, bobApp]) {
		await waitForState(page, async (id) => {
			const { channels } = await import('/src/lib/channelStore.ts');
			let state;
			channels.subscribe((value) => { state = value; })();
			return state?.some((channel) => channel.id === id);
		}, dm.channelId);
		await openDmConversation(page, dm.channelId);
		await page.locator('.dm-conversation .privacy-badge[data-state="experimental-encryption"]').waitFor({ state: 'visible' });
	}

	// 1. Forty encrypted messages from Alice; Bob's app reads them once.
	const composer = aliceApp.page.locator('.dm-conversation .composer__input');
	for (let i = 0; i < MESSAGES; i++) {
		await composer.fill(text(i));
		// One at a time, as a person types. The composer limits how fast one person can send,
		// so press Send again until it takes the message.
		for (let attempt = 0; attempt < 40 && (await composer.inputValue()) !== ''; attempt++) {
			await aliceApp.page.locator('.dm-conversation .composer__send').click();
			await new Promise((resolve) => setTimeout(resolve, 400));
		}
		await aliceApp.page.locator('.dm-conversation').getByText(text(i), { exact: true }).waitFor({ timeout: 20000 });
	}
	await bobApp.page.locator('.dm-conversation').getByText(text(MESSAGES - 1)).waitFor();
	const stored = (await api(`/api/messages/${dm.channelId}?limit=100`, 'GET', null, bob.accessToken)).messages;
	assert.ok(stored.length >= MESSAGES, `${stored.length} messages stored`);
	assert.ok(stored.every((row) => row.content.startsWith('wabi-e2ee-v1:')), 'the server holds envelopes only');

	// 2. Bob reopens the app against a slow server.
	let statusRequests = 0;
	let failStatus = false;
	await bobApp.context.route(/\/api\/e2ee\/channels\/[^/]+$/, async (route) => {
		statusRequests += 1;
		await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
		if (failStatus) return route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"Rate limit exceeded. Please slow down."}' });
		return route.continue();
	});
	await bobApp.page.reload({ waitUntil: 'domcontentloaded' });
	await waitForAppShell(bobApp.page);
	await waitForState(bobApp.page, async (id) => {
		const { channels } = await import('/src/lib/channelStore.ts');
		let state;
		channels.subscribe((value) => { state = value; })();
		return state?.some((channel) => channel.id === id);
	}, dm.channelId);
	statusRequests = 0;
	const opened = Date.now();
	await openDmConversation(bobApp.page, dm.channelId);
	// The history page shown holds the newest messages; wait until each of the last 20 is readable.
	for (let i = MESSAGES - 20; i < MESSAGES; i++) await bobApp.page.locator('.dm-conversation').getByText(text(i), { exact: true }).waitFor();
	const shownMs = Date.now() - opened;
	const requestsOnOpen = statusRequests;
	const sawEnvelope = await bobApp.page.evaluate(() => window.__sawEnvelope.length > 0);
	console.log(`MEASURE: 20 newest of ${MESSAGES} encrypted messages readable ${shownMs} ms after opening (status latency ${LATENCY_MS} ms); room-status requests while opening: ${requestsOnOpen}; raw envelope ever on screen: ${sawEnvelope}`);
	await bobApp.page.screenshot({ path: `${scratch}/bob-open.png` });

	assert.equal(sawEnvelope, false, 'no raw envelope text ever reached the page');
	// The conversation view's own checks: a fixed handful, never one per message (40 here).
	assert.ok(requestsOnOpen <= 4, `a fixed handful of status requests, not one per message (saw ${requestsOnOpen})`);
	assert.ok(shownMs < 5000, `messages readable within 5 s (took ${shownMs} ms)`);

	// 3. The status check starts failing. Background rechecks must not nag or pause sending.
	failStatus = true;
	statusRequests = 0;
	for (let i = 0; i < 3; i++) {
		await bobApp.page.evaluate(() => window.dispatchEvent(new Event('focus')));
		await new Promise((resolve) => setTimeout(resolve, 2500));
	}
	assert.ok(statusRequests >= 2, `background checks ran and failed (${statusRequests})`);
	assert.equal(await bobApp.page.locator('.dm-conversation [data-dm-notice="error"]').count(), 0, 'no "Couldn\'t check" notice for a failed background check');
	assert.equal(await bobApp.page.locator('.dm-conversation .dm-gate').count(), 0, 'sending is not paused while the status is known');
	await bobApp.page.locator('.dm-conversation .composer__input').fill('still sending while the check fails');
	assert.ok(await bobApp.page.locator('.dm-conversation .composer__send').isEnabled(), 'the composer stays usable');

	console.log(`PASS: encrypted DM opens without raw envelopes, ${requestsOnOpen} status request(s), ${shownMs} ms with ${LATENCY_MS} ms latency; failed background checks stay quiet. Artifacts: ${scratch}`);
} finally {
	for (const socket of sockets) socket.close();
	await browser?.close();
	await vite?.close();
	if (server.exitCode === null) {
		const exited = new Promise((resolve) => server.once('exit', resolve));
		server.kill('SIGTERM');
		await exited;
	}
}
