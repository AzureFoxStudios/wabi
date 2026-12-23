// Two-account proof of "Talk directly" (docs/plans/2026-12-01-direct-dm-when-server-down.md).
// Disposable Authority and data directory only. Never point this at a live Authority.
//   WABI_DM_TEST_BINARY=/path/to/wabi-server node scripts/direct-dm-server-down-smoke.mjs
//
// 1. Alice and Bob exchange one encrypted message each way, so each device pins the other's key.
// 2. The Authority is stopped. Both DMs offer "Talk directly".
// 3. A tampered code is refused. Then the real codes are swapped through the dialog's own fields.
// 4. Messages go both ways over the direct connection with the ML-KEM layer on; the device
//    fingerprints shown on each side match; no message text reaches localStorage,
//    sessionStorage or IndexedDB.
// 5. The Authority restarts: the dialog says so, and the conversation's history still holds only
//    the two encrypted messages from before the outage.
// 6. Alice ends the chat; Bob is told she left.
//
// One machine over loopback with real WebRTC in headful Chromium. This is not proof of NAT
// traversal, of two real networks, or of any other browser or the desktop apps.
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

const frontendRoot = fileURLToPath(new URL('../', import.meta.url));
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const dependencyRoot = await realpath(`${frontendRoot}/node_modules`).catch(() => frontendRoot);
const scratch = await mkdtemp('/tmp/wabi-direct-dm-');
const listener = net.createServer();
await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const binary = process.env.WABI_DM_TEST_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
const serverLog = [];
let server = null;
const sockets = [];
let vite;
let browser;

const ALICE_DIRECT = 'direct hello from Alice, not saved';
const BOB_DIRECT = 'direct reply from Bob, not saved';

function startAuthority() {
	server = spawn(binary, ['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)], {
		cwd: scratch, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` }, stdio: ['ignore', 'pipe', 'pipe']
	});
	server.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
	server.stderr.on('data', (chunk) => serverLog.push(String(chunk)));
}

async function authorityReady() {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (server.exitCode !== null) throw new Error(`Authority exited: ${serverLog.slice(-20).join('')}`);
		try { if ((await fetch(`${origin}/readyz`)).ok) return; } catch { /* booting */ }
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error('Authority did not become ready');
}

async function stopAuthority() {
	const exited = new Promise((resolve) => server.once('exit', resolve));
	server.kill('SIGTERM');
	await exited;
}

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

async function connect(account) {
	const socket = io(origin, { autoConnect: false, reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	sockets.push(socket);
	const initialized = event(socket, 'init');
	socket.on('connect', () => socket.emit('join', account.user.username));
	socket.connect();
	await initialized;
	return socket;
}

/** Every string the page can reach in its own storage, to prove the direct chat stored nothing. */
async function storedText(page) {
	return page.evaluate(async () => {
		const parts = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
		for (const info of await indexedDB.databases()) {
			if (!info.name) continue;
			const db = await new Promise((resolve, reject) => {
				const request = indexedDB.open(info.name);
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			for (const storeName of db.objectStoreNames) {
				const rows = await new Promise((resolve, reject) => {
					const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
				parts.push(JSON.stringify(rows, (_key, value) => (value instanceof ArrayBuffer || ArrayBuffer.isView(value) ? Array.from(new Uint8Array(value.buffer ?? value)) : value)));
			}
			db.close();
		}
		return parts.join('\n');
	});
}

const factValue = (page, term) => page.locator('.direct-dm__facts dt', { hasText: term }).locator('xpath=following-sibling::dd[1]');

try {
	startAuthority();
	await authorityReady();
	const alice = await api('/api/auth/register', 'POST', { username: 'direct_alice', password: 'Disposable-direct-9825!' });
	const bob = await api('/api/auth/register', 'POST', { username: 'direct_bob', password: 'Disposable-direct-9825!' });
	const aliceSocket = await connect(alice);

	process.env.VITE_SOCKET_URL = origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: frontendRoot, cacheDir: `${scratch}/vite-cache`, logLevel: 'error', server: {
		host: '127.0.0.1', port: 0, open: false, fs: { allow: [projectRoot, dependencyRoot] }
	} });
	await vite.listen();
	const app = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({
		headless: false,
		// Two browser contexts on one machine: let host candidates carry the real address instead
		// of an mDNS name this sandbox cannot resolve. A test-environment flag only.
		args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
		...(process.env.WABI_SMOKE_CHROMIUM_PATH ? { executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH } : {})
	});

	async function openApp(account) {
		const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
		await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app });
		// WABI_DIRECT_DM_NO_KEM=1 runs the pairing as an engine without ML-KEM does (plain over DTLS).
		if (process.env.WABI_DIRECT_DM_NO_KEM === '1') {
			await context.addInitScript(() => { delete SubtleCrypto.prototype.encapsulateBits; });
		}
		// Evidence for a connection that never opens: what each side gathered and where it stopped.
		await context.addInitScript(() => {
			const Native = window.RTCPeerConnection;
			const seen = window.__directDmRtc = { candidates: [], states: [], channel: [] };
			// Only the kind of each frame is kept, never its text.
			const started = performance.now();
			const note = (what, data) => {
				let kind = '';
				try { kind = typeof data === 'string' ? ` ${JSON.parse(data).t}` : ''; } catch { kind = ' not a frame'; }
				seen.channel.push(`${Math.round(performance.now() - started)}ms ${what}${kind}`);
			};
			const watch = (channel) => {
				for (const name of ['open', 'message', 'closing', 'close', 'error']) channel.addEventListener(name, (event) => note(name, event.data));
				const send = channel.send.bind(channel);
				channel.send = (data) => { note(`send while ${channel.readyState}`, data); send(data); };
				note(`channel while ${channel.readyState}`);
			};
			window.RTCPeerConnection = class extends Native {
				constructor(...args) {
					super(...args);
					this.addEventListener('datachannel', (event) => watch(event.channel));
					this.addEventListener('icecandidate', (event) => { if (event.candidate) seen.candidates.push(`${event.candidate.type} ${event.candidate.protocol} ${event.candidate.address}`); });
					for (const name of ['iceconnectionstatechange', 'connectionstatechange', 'icegatheringstatechange']) {
						this.addEventListener(name, () => seen.states.push(`${name}: ${this.iceGatheringState}/${this.iceConnectionState}/${this.connectionState}`));
					}
				}
				createDataChannel(...args) {
					const channel = super.createDataChannel(...args);
					watch(channel);
					return channel;
				}
			};
			window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native);
		});
		await context.addInitScript(({ serverUrl, login }) => {
			const scope = encodeURIComponent(serverUrl);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, login.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
		}, { serverUrl: origin, login: account });
		const page = await context.newPage();
		page.setDefaultTimeout(30000); page.setDefaultNavigationTimeout(90_000);
		await page.goto(app, { waitUntil: 'domcontentloaded' });
		await waitForAppShell(page);
		return page;
	}

	// 1. Both apps register their devices, then exchange one encrypted message each way.
	const alicePage = await openApp(alice);
	const bobPage = await openApp(bob);
	for (const account of [alice, bob]) {
		let registered = false;
		for (let attempt = 0; attempt < 100 && !registered; attempt++) {
			registered = (await api('/api/e2ee/devices', 'GET', null, account.accessToken)).devices.length > 0;
			if (!registered) await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.ok(registered, `${account.user.username} registered an encryption device`);
	}
	const created = event(aliceSocket, 'dm-created', (row) => row.otherUser?.id === `user-${bob.user.id}`);
	aliceSocket.emit('create-dm', { targetUserId: `user-${bob.user.id}` });
	const dm = await created;
	for (const page of [alicePage, bobPage]) {
		await waitForState(page, async (id) => {
			const { channels } = await import('/src/lib/channelStore.ts');
			let state;
			channels.subscribe((value) => { state = value; })();
			return state?.some((channel) => channel.id === id);
		}, dm.channelId);
		await openDmConversation(page, dm.channelId);
		await page.locator('.dm-conversation .privacy-badge[data-state="experimental-encryption"]').waitFor({ state: 'visible', timeout: 30000 });
	}
	await alicePage.locator('.dm-conversation .composer__input').fill('encrypted hello from Alice');
	await alicePage.locator('.dm-conversation .composer__send').click();
	await bobPage.locator('.dm-conversation').getByText('encrypted hello from Alice').waitFor();
	await bobPage.locator('.dm-conversation .composer__input').fill('encrypted reply from Bob');
	await bobPage.locator('.dm-conversation .composer__send').click();
	await alicePage.locator('.dm-conversation').getByText('encrypted reply from Bob').waitFor();
	assert.equal((await api(`/api/messages/${dm.channelId}`, 'GET', null, alice.accessToken)).messages.length, 2, 'two encrypted messages before the outage');
	for (const socket of sockets) socket.close();

	// 2. The Authority goes away. Each DM offers a direct chat.
	await stopAuthority();
	for (const page of [alicePage, bobPage]) {
		await page.locator('.dm-direct-notice').getByText("Can't reach the server").waitFor({ timeout: 40000 });
	}

	// 3a. Alice makes a code.
	await alicePage.locator('.dm-direct-notice').getByRole('button', { name: 'Talk directly' }).click();
	const aliceDialog = alicePage.locator('.direct-dm');
	await aliceDialog.getByText("Connecting directly shows each of you the other's IP address").waitFor();
	await aliceDialog.getByRole('button', { name: 'Create a code' }).click();
	await alicePage.waitForFunction(() => document.querySelector('#direct-dm-mine')?.value?.startsWith('WABI-DIRECT-1:'));
	const aliceCode = await alicePage.locator('#direct-dm-mine').inputValue();
	assert.ok(aliceCode.length < 16000, `code fits the size limit (${aliceCode.length} chars)`);
	await aliceDialog.getByRole('button', { name: 'Copy code' }).click();
	await aliceDialog.getByText('Code copied').waitFor();
	assert.equal(await alicePage.evaluate(() => navigator.clipboard.readText()), aliceCode, 'Copy code puts the whole code on the clipboard');

	// 3b. Bob closes the notice first: it stays closed, and the header still offers the chat.
	await bobPage.locator('.dm-direct-notice').getByRole('button', { name: 'Dismiss' }).click();
	await bobPage.locator('.dm-direct-notice').waitFor({ state: 'detached' });
	await new Promise((resolve) => setTimeout(resolve, 6000));
	assert.equal(await bobPage.locator('.dm-direct-notice').count(), 0, 'a closed notice stays closed during the outage');
	// Then he pastes a tampered copy: refused, with a reason, and no reply code is made.
	await bobPage.locator('.dm-header-direct').click();
	const bobDialog = bobPage.locator('.direct-dm');
	await bobDialog.getByRole('button', { name: 'I have a code' }).click();
	const middle = Math.floor(aliceCode.length / 2);
	const tampered = aliceCode.slice(0, middle) + (aliceCode[middle] === 'A' ? 'B' : 'A') + aliceCode.slice(middle + 1);
	await bobPage.locator('#direct-dm-offer').fill(tampered);
	await bobDialog.getByRole('button', { name: 'Make my reply code' }).click();
	await bobDialog.locator('.w-notice[role="alert"]').waitFor();
	const refusal = await bobDialog.locator('.w-notice[role="alert"]').innerText();
	assert.match(refusal, /isn't a direct chat code|was changed|was refused/, `tampered code refused with a reason: ${refusal}`);
	assert.equal(await bobPage.locator('#direct-dm-mine').count(), 0, 'no reply code for a tampered offer');

	// 3c. The real code, through the dialog's own fields.
	await bobDialog.getByRole('button', { name: 'Start again' }).click();
	await bobDialog.getByRole('button', { name: 'I have a code' }).click();
	await bobPage.locator('#direct-dm-offer').fill(aliceCode);
	await bobDialog.getByRole('button', { name: 'Make my reply code' }).click();
	await bobPage.waitForFunction(() => document.querySelector('#direct-dm-mine')?.value?.startsWith('WABI-DIRECT-1:'));
	const bobCode = await bobPage.locator('#direct-dm-mine').inputValue();
	await alicePage.locator('#direct-dm-reply').fill(bobCode);
	await aliceDialog.getByRole('button', { name: 'Connect' }).click();

	// 4. Open on both sides, with the ML-KEM layer, then messages both ways.
	let pqLayer = 'off';
	for (const page of [alicePage, bobPage]) {
		await page.locator('.direct-dm[data-phase="open"]').waitFor({ timeout: 60000 }).catch(async (error) => {
			for (const [who, each] of [['Alice', alicePage], ['Bob', bobPage]]) {
				console.error(`${who}: phase ${await each.locator('.direct-dm').getAttribute('data-phase').catch(() => 'no dialog')}`);
				console.error(`${who}: ${JSON.stringify(await each.evaluate(() => window.__directDmRtc).catch(() => null))}`);
				console.error(`${who}: ${(await each.locator('.direct-dm').innerText().catch(() => '')).replace(/WABI-DIRECT-1:\S+/g, '<code>').slice(0, 600)}`);
			}
			throw error;
		});
		// The layer is on exactly when this engine has ML-KEM; without it the chat still opens.
		const kem = await page.evaluate(() => typeof crypto.subtle.encapsulateBits === 'function');
		pqLayer = kem ? 'on' : 'off';
		assert.equal(await page.locator('.direct-dm__facts dd[data-pq]').getAttribute('data-pq'), pqLayer, `the ML-KEM layer is ${pqLayer} when the engine ${kem ? 'has' : 'lacks'} ML-KEM`);
		assert.equal(await factValue(page, 'Route').innerText(), 'Direct (peer-to-peer)');
	}
	// The answering side speaks only when spoken to: what it sends first is sometimes lost.
	const heard = (await bobPage.evaluate(() => window.__directDmRtc.channel)).map((line) => line.replace(/^\d+ms /, ''));
	const [firstFrame, firstSend] = [heard.findIndex((line) => line.startsWith('message')), heard.findIndex((line) => line.startsWith('send'))];
	assert.ok(firstFrame >= 0 && firstSend > firstFrame, `Bob answers Alice's first frame: ${heard.join(', ')}`);
	assert.equal(await factValue(alicePage, 'Your device').innerText(), await factValue(bobPage, 'Their device').innerText(), 'Alice\'s fingerprint is what Bob sees');
	assert.equal(await factValue(bobPage, 'Your device').innerText(), await factValue(alicePage, 'Their device').innerText(), 'Bob\'s fingerprint is what Alice sees');

	await alicePage.locator('#direct-dm-draft').fill(ALICE_DIRECT);
	await alicePage.locator('#direct-dm-draft').press('Enter');
	await bobDialog.locator('.direct-dm__stream').getByText(ALICE_DIRECT).waitFor();
	await bobPage.locator('#direct-dm-draft').fill(BOB_DIRECT);
	await bobDialog.getByRole('button', { name: 'Send' }).click();
	await aliceDialog.locator('.direct-dm__stream').getByText(BOB_DIRECT).waitFor();
	await alicePage.screenshot({ path: `${scratch}/direct-alice.png` });
	await bobPage.screenshot({ path: `${scratch}/direct-bob.png` });

	for (const [page, who] of [[alicePage, 'Alice'], [bobPage, 'Bob']]) {
		const stored = await storedText(page);
		for (const text of [ALICE_DIRECT, BOB_DIRECT]) assert.ok(!stored.includes(text), `${who}'s storage does not contain "${text}"`);
	}

	// 5. The Authority comes back. The chat stays open and says so; history is unchanged.
	startAuthority();
	await authorityReady();
	for (const page of [alicePage, bobPage]) {
		await page.locator('.direct-dm').getByText('The server is reachable again.').waitFor({ timeout: 90000 });
		assert.equal(await page.locator('.direct-dm[data-phase="open"]').count(), 1, 'the direct chat stays open when the server returns');
	}
	const history = (await api(`/api/messages/${dm.channelId}`, 'GET', null, alice.accessToken)).messages;
	assert.equal(history.length, 2, 'the conversation still holds only the two messages from before the outage');
	for (const row of history) {
		assert.match(row.content, /^wabi-e2ee-v1:/, 'history holds encrypted envelopes');
		for (const text of [ALICE_DIRECT, BOB_DIRECT]) assert.ok(!row.content.includes(text), 'no direct message reached the server');
	}

	// 6. Alice ends the chat. Bob is told, and his copy stays only until he closes it.
	await aliceDialog.getByRole('button', { name: 'End chat' }).click();
	await alicePage.locator('.direct-dm').waitFor({ state: 'detached' });
	assert.equal(await alicePage.evaluate(async () => {
		const { directDm } = await import('/src/lib/directDm/directDmSession.ts');
		let view;
		directDm.subscribe((value) => { view = value; })();
		return view.messages.length;
	}), 0, 'ending the chat forgets its messages');
	await bobDialog.getByText('direct_alice left the direct chat.').waitFor({ timeout: 30000 });
	await bobPage.getByRole('button', { name: 'Close dialog' }).click();
	await bobPage.locator('.direct-dm').waitFor({ state: 'detached' });

	console.log(`PASS: direct DM with the server down: notice, tampered code refused, codes swapped in the UI, ML-KEM layer ${pqLayer}, messages both ways, fingerprints match, nothing stored, history unchanged after restart, peer-left notice. Artifacts: ${scratch}`);
} finally {
	for (const socket of sockets) socket.close();
	await browser?.close();
	await vite?.close();
	if (server && server.exitCode === null) await stopAuthority().catch(() => {});
}
