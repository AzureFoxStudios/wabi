// The small private chat in the Scratchpad tray, on its own, in a browser that gets no device key because all
// eight places are taken. Its message box stays shut: while nobody has said anything about the key, after the
// refusal, and after a place came free while the line was down. It opens by itself once this browser has its key
// and the server has said how the chat stands with it. It starts an empty server of its own
// (disposable-server.mjs), and the app that server serves: build the frontend and the server first.
//   node scripts/tray-without-a-key-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { io } from 'socket.io-client';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openDmConversation, waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const password = `${randomUUID()}Aa1!`;
const ok = (what) => console.log(`ok  ${what}`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
/** A private chat between the two, made over a connection of its own. */
async function privateChat(account, other) {
	const socket = io(base, { reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	const heard = (name) => new Promise((resolve, reject) => { const late = setTimeout(() => reject(new Error(`no ${name}`)), 30_000); socket.once(name, (payload) => { clearTimeout(late); resolve(payload); }); });
	const ready = heard('init');
	const again = setInterval(() => { if (socket.connected) socket.emit('join', account.user.username); }, 500);
	await ready.finally(() => clearInterval(again));
	const made = heard('dm-created');
	socket.emit('create-dm', { targetUserId: `user-${other.user.id}` });
	const { channelId } = await made;
	socket.disconnect();
	return channelId;
}
const publicKey = async (name, uses) => Buffer.from(await webcrypto.subtle.exportKey('raw', (await webcrypto.subtle.generateKey({ name, namedCurve: 'P-256' }, true, uses)).publicKey)).toString('base64');

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
async function openApp(account, before = async () => {}) {
	const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
	await context.addInitScript(({ url, login }) => {
		const scope = encodeURIComponent(url);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, login.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
		localStorage.setItem('wabi_locale', 'en');
	}, { url: base, login: account });
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	await before(page);
	await page.goto(base, { waitUntil: 'domcontentloaded' });
	await waitForAppShell(page);
	return page;
}

try {
	const register = (username) => api('/api/auth/register', null, { username, handle: username, password });
	await register('gardener');
	const theo = await register('theo'), iris = await register('iris');
	for (let n = 1; n <= 8; n++) {
		await api('/api/e2ee/devices', theo.accessToken, { deviceId: `place-taken-${n}`, label: `Browser ${n}`, encryptionPublicKey: await publicKey('ECDH', ['deriveBits']), signingPublicKey: await publicKey('ECDSA', ['sign', 'verify']) });
	}
	const dm = await privateChat(theo, iris);
	const irisPage = await openApp(iris);
	await openDmConversation(irisPage, dm);
	for (const end = Date.now() + 30_000; !(await api(`/api/e2ee/channels/${dm}`, theo.accessToken)).enabled; await wait(200)) assert(Date.now() < end, 'the chat was not encrypted');
	await irisPage.context().close();

	// What the page asks about keys goes through here. `dead`: the line is down for it.
	const line = { key: 'dead', status: 'dead' };
	const keys = [], looks = [];
	const page = await openApp(theo, async (fresh) => {
		await fresh.route(/\/api\/e2ee\/devices$/, async (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			if (line.key === 'dead') { keys.push('dropped'); return route.abort(); }
			await wait(2000); // long enough to see a box that opens before the answer
			const answer = await route.fetch();
			keys.push(answer.ok() ? 'got' : 'refused');
			await route.fulfill({ response: answer });
		});
		await fresh.route(new RegExp(`/api/e2ee/channels/${dm}$`), async (route) => {
			if (line.status === 'dead') return route.abort();
			const hasKey = keys.includes('got');
			await wait(hasKey ? 2000 : 0);
			const answer = await route.fetch(), status = await answer.json();
			looks.push({ hasKey, at: await page.evaluate(() => performance.now()) });
			// Somebody in the chat has to hand the new device its key first. That is not what this looks at, so it counts as done.
			await route.fulfill({ response: answer, json: { ...status, needsRekey: false } });
		});
	});

	// The chat is opened in the DMs panel, and that closes again. The People panel stays, with the tray under it.
	// Nobody has said anything about the key yet.
	await page.locator('.stub').filter({ hasText: 'DMs' }).click();
	await page.locator('.dm-row').filter({ hasText: 'iris' }).first().click();
	await page.locator('.dm-message-view').waitFor();
	await page.getByRole('button', { name: 'Expand Scratchpad' }).click();
	await page.getByRole('group', { name: 'Tray view' }).getByRole('button', { name: 'iris' }).click();
	const tray = page.locator('.micro-dm'), paused = tray.locator('.micro-dm-paused'), box = tray.locator('input[type="text"]');
	await paused.waitFor();
	await page.evaluate(() => {
		window.__boxes = [];
		new MutationObserver(() => { if (document.querySelector('.micro-dm input[type="text"]')) window.__boxes.push(performance.now()); }).observe(document.body, { childList: true, subtree: true });
	});
	await page.locator('.stub').filter({ hasText: 'DMs' }).click();
	await page.locator('.dm-message-view').waitFor({ state: 'detached' });
	assert(await paused.isVisible(), 'the tray went with the DMs panel');
	const boxes = () => page.evaluate(() => window.__boxes);
	const until = async (what, holds) => { for (const end = Date.now() + 60_000; !(await holds()); await wait(200)) assert(Date.now() < end, `${what}: ${JSON.stringify({ keys, looks, boxes: (await boxes()).length })}`); };

	const before = keys.length;
	line.key = line.status = 'up';
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await until('the tray never asked for the key', () => keys.slice(before).includes('refused'));
	await until('nobody looked at the chat', () => looks.length > 0);
	await wait(1500);
	assert.deepEqual([await boxes(), await paused.isVisible()], [[], true]);
	ok('the ninth browser, tray alone: shut while nobody has said anything, and after the refusal');

	line.key = 'dead';
	await api('/api/e2ee/devices/place-taken-1', theo.accessToken, undefined, 'DELETE');
	const dropped = keys.length;
	await server.restart();
	await until('the tray did not ask when the line was back', () => keys.length > dropped);
	await wait(1000);
	assert.deepEqual([await boxes(), await paused.isVisible()], [[], true]);
	ok('a place is free and the question for it gets lost: still shut');

	line.key = 'up';
	await until('the tray did not ask again by itself', () => keys.includes('got'));
	await box.waitFor();
	const [opened] = await boxes(), answered = looks.find(({ hasKey }) => hasKey);
	assert(answered && opened > answered.at, `the box opened before the chat was looked at with the new key: ${opened} ${JSON.stringify(looks)}`);
	ok('it asks again by itself, gets its key, and opens once the chat was looked at with it');

	// Nobody has handed the new device the key of this chat, and the page was told otherwise (above): what it
	// knows is wrong, so nothing can be sent.
	await box.fill('Soup at seven?');
	await box.press('Enter');
	await page.getByText('Nothing was sent.').first().waitFor();
	assert.equal(await box.inputValue(), 'Soup at seven?');
	assert.equal(await tray.locator('.micro-dm-row').filter({ hasText: 'Soup at seven?' }).count(), 0);
	ok('what could not be sent still stands in the box');
} finally {
	await browser.close();
	await server.stop();
}
