// An older backup of the server is put back, from before the chat of two people was encrypted. Their browsers
// know it as encrypted. Nobody loses the chat, no word goes out readable, and it goes on by itself with a new key
// once both are there. Where somebody chose server-readable meanwhile, a person starts it. Anna at desktop width,
// Ben on a phone. It starts an empty server of its own (disposable-server.mjs), with made-up accounts, and the
// app that server serves: build the frontend and the server first.
//   node scripts/encryption-starts-again-browser-smoke.mjs
// WABI_E2E_SHOTS names a folder for the pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { emptyServer } from './disposable-server.mjs';
import { openDmConversation, waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const kept = await mkdtemp(join(tmpdir(), 'wabi-older-backup-'));
const shots = process.env.WABI_E2E_SHOTS;
const password = `${randomUUID()}Aa1!`;
const ok = (what) => console.log(`ok  ${what}`);

async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert.equal(response.status, 200, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}

/** A chat of two, made over a connection that is closed again before the backup. */
async function chatBetween(one, other) {
	const socket = io(base, { reconnection: false, transports: ['websocket'], auth: { token: one.accessToken } });
	try {
		return await new Promise((resolve, reject) => {
			setTimeout(() => reject(new Error('no chat was made')), 30_000).unref();
			socket.on('connect', () => socket.emit('join', one.user.username));
			socket.on('init', () => socket.emit('create-dm', { targetUserId: `user-${other.user.id}` }));
			socket.on('dm-created', ({ channelId }) => resolve(channelId));
		});
	} finally { socket.disconnect(); }
}

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
async function openApp(account, phone) {
	const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1360, height: 860 } });
	await context.addInitScript(({ url, login }) => {
		const scope = encodeURIComponent(url);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, login.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { url: base, login: account });
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	await page.goto(base, { waitUntil: 'domcontentloaded' });
	await waitForAppShell(page);
	return page;
}

const chat = (page) => page.locator('.dm-conversation');
const gate = (page) => chat(page).locator('.dm-gate');
const reads = (page, words) => chat(page).getByText(words, { exact: true }).first().waitFor();
async function say(page, words) {
	const box = chat(page).locator('textarea').first();
	await box.fill(words);
	await box.press('Enter');
	await reads(page, words);
}
const look = (page, name) => shots ? page.screenshot({ path: `${shots}/${name}.png` }) : null;

try {
	const [, anna, ben] = [await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password }),
		await api('/api/auth/register', null, { username: 'anna', handle: 'anna', password }), await api('/api/auth/register', null, { username: 'ben', handle: 'ben', password })];
	const dm = await chatBetween(anna, ben);
	const open = async (page) => { await page.reload({ waitUntil: 'domcontentloaded' }); await openDmConversation(page, dm); };
	const putBack = () => server.restart(async (data) => { await rm(data, { recursive: true, force: true }); await cp(kept, data, { recursive: true }); });
	/** What the server holds of the chat is sealed, all of it. */
	const sealed = async (count) => {
		const { messages } = await api(`/api/messages/${dm}`, anna.accessToken);
		assert.equal(messages.length, count, JSON.stringify(messages));
		for (const { content } of messages) assert.match(content, /^wabi-e2ee-v1:/);
	};
	await server.restart((data) => cp(data, kept, { recursive: true }));

	const annaPage = await openApp(anna, false), benPage = await openApp(ben, true);
	for (const page of [annaPage, benPage]) await openDmConversation(page, dm);
	await say(annaPage, 'The old secret');
	await reads(benPage, 'The old secret');
	await sealed(1);
	ok('a new chat is encrypted (experimental) and both read it');

	await benPage.context().setOffline(true);
	await putBack();
	await open(annaPage);
	await gate(annaPage).getByText('Encryption has to start again', { exact: true }).waitFor();
	// On a server reached over plain http one more sentence follows the name.
	await gate(annaPage).getByText('Waiting for ben.').waitFor();
	assert.equal(await chat(annaPage).locator('textarea').count(), 0, 'the message box is open although nothing can be sealed');
	await look(annaPage, 'waits');
	ok('after the older backup Anna’s chat says that it waits for Ben’s device, and sends nothing');

	await benPage.context().setOffline(false);
	await open(benPage);
	await say(benPage, 'Back again');
	await reads(annaPage, 'Back again');
	await say(annaPage, 'There you are');
	await reads(benPage, 'There you are');
	await sealed(2);
	ok('with Ben there it goes on by itself, and both read each other');

	await annaPage.context().setOffline(true);
	await putBack();
	await open(benPage);
	await api(`/api/e2ee/channels/${encodeURIComponent(dm)}/allow-server-readable`, ben.accessToken, {});
	await annaPage.context().setOffline(false);
	await open(annaPage);
	await gate(annaPage).getByText(/^On the server this conversation is server-readable now\./).waitFor();
	assert.equal(await chat(annaPage).locator('textarea').count(), 0, 'the message box is open although somebody chose server-readable');
	await look(annaPage, 'asks');
	await gate(annaPage).getByRole('button', { name: 'Trust devices and update keys' }).click();
	await say(annaPage, 'Sealed again');
	await reads(benPage, 'Sealed again');
	await sealed(1);
	ok('where somebody chose server-readable since, it waits for a person, and one press is enough');
} finally {
	await browser.close();
	await server.stop();
	await rm(kept, { recursive: true, force: true });
}
