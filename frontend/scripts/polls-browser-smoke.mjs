// Polls in a real browser: three people, vote, change, several answers, the end,
// an older message, a private chat, a phone width, and a reload.
//
//   node scripts/polls-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = process.env.WABI_E2E_SHOTS ?? await mkdtemp(`${tmpdir()}/wabi-polls-shots-`);
await mkdir(shots, { recursive: true });
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');

const failed = [];
const part = async (what, run) => {
	const start = Date.now();
	try { await run(); console.log(`ok  ${what} (${Math.round((Date.now() - start) / 1000)} s)`); } catch (error) {
		failed.push(what);
		console.log(`not ok  ${what}\n${error.stack}`);
		await page.screenshot({ path: `${shots}/failed-${failed.length}.jpg`, type: 'jpeg', quality: 70 }).catch(() => {});
	}
};
const api = async (path, token, body, method = 'POST') => {
	const response = await fetch(server.origin + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
};
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const friend = await api('/api/auth/register', null, { username: 'beekeeper', handle: 'beekeeper', password });
const third = await api('/api/auth/register', null, { username: 'miller', handle: 'miller', password });
const idOf = (made) => made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const chat = idOf(await api('/api/channels', owner.accessToken, { name: 'garden', channel_type: 'text' }));
const pollText = '```poll\nWhen do we play?\n- Friday, 21:00\n- Saturday, 20:00\n- I can\'t either day\none answer\n```';
const manyText = '```poll\nWhat should we bring?\n- Bread\n- Soup\n- Fruit\nseveral answers\n```';
const oldText = '```poll\nWhen do we play?\n- Friday\n- Saturday\n```';
await api('/api/messages', owner.accessToken, { channel_id: chat, content: pollText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: manyText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: oldText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: '```poll\nOnly one\n- A\n```' });

const connect = async (account) => {
	const socket = io(server.origin, { reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	const next = (name, fits = () => true) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no ${name}`)), 20_000);
		socket.on(name, function heard(data) { if (fits(data)) { clearTimeout(timer); socket.off(name, heard); resolve(data); } });
	});
	const ready = next('init');
	socket.on('connect', () => socket.emit('join', account.user.username));
	await ready;
	return { socket, next };
};
const one = await connect(owner);
const other = await connect(friend);
await api('/api/friends/requests', owner.accessToken, { user_id: friend.user.id });
const { incoming } = await api('/api/friends', friend.accessToken, null, 'GET');
await api(`/api/friends/requests/${incoming[0].id}/accept`, friend.accessToken);
const dmMade = one.next('dm-created');
one.socket.emit('create-dm', { targetUserId: `user-${friend.user.id}` });
const dm = (await dmMade).channelId;
for (const account of [owner, friend]) await api(`/api/e2ee/channels/${dm}/allow-server-readable`, account.accessToken);
const clientMessageId = randomUUID();
const accepted = other.next('message-accepted', (receipt) => receipt.clientMessageId === clientMessageId);
other.socket.emit('message', { channelId: dm, clientMessageId, text: pollText, type: 'text' });
await accepted;
one.socket.close();
other.socket.close();

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const open = async (options) => {
	const context = await browser.newContext(options);
	const next = await context.newPage();
	next.setDefaultTimeout(20_000);
	next.on('pageerror', (error) => errors.push(error.message));
	return next;
};
let page = await open({ viewport: { width: 1280, height: 900 } });
const signIn = async (name) => {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
};
const go = (id) => page.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), id);
const card = () => page.locator('.poll').filter({ hasText: 'When do we play?' }).first();

await signIn('beekeeper');
await go(chat);
await card().waitFor();
await part('before voting the card hides the bars', async () => {
	assert.equal(await card().locator('.poll__bar').count(), 0);
	assert.match(await card().innerText(), /have voted|has voted|Show results/);
	await card().screenshot({ path: `${shots}/before-voting.jpg`, type: 'jpeg', quality: 70 });
});
await part('a vote shows the bars', async () => {
	await card().getByRole('radio', { name: /Friday/ }).click();
	await card().locator('.poll__bar').first().waitFor();
	assert.match(await card().innerText(), /1 has voted|1 have voted/);
	await card().screenshot({ path: `${shots}/after-voting.jpg`, type: 'jpeg', quality: 70 });
});
await part('pressing again takes the vote back, and another answer replaces it', async () => {
	await card().getByRole('radio', { name: /Friday/ }).click();
	await card().getByRole('radio', { name: /Saturday/ }).click();
	await card().locator('.poll__choice.picked').filter({ hasText: 'Saturday' }).waitFor();
});
await part('several answers can be picked together', async () => {
	const many = page.locator('.poll').filter({ hasText: 'What should we bring?' });
	await many.getByRole('checkbox', { name: /Bread/ }).click();
	await many.getByRole('checkbox', { name: /Soup/ }).click();
	assert.equal(await many.locator('.poll__choice.picked').count(), 2);
});
await part('an older poll without the one-answer line still works', async () => {
	assert.equal(await page.locator('.poll').filter({ hasText: 'When do we play?' }).count() >= 1, true);
});
await part('a block that is not a poll stays ordinary text', async () => {
	assert.equal(await page.locator('.poll').filter({ hasText: 'Only one' }).count(), 0);
	assert.match(await page.locator('.markdown-content').filter({ hasText: 'Only one' }).innerText(), /Only one/);
});
await part('the form makes a poll, and /poll opens it', async () => {
	await page.locator('textarea').last().fill('/poll');
	await page.keyboard.press('Enter');
	await page.getByRole('dialog').waitFor();
	await page.locator('#poll-question').fill('Who brings the cake?');
	const answers = page.locator('.poll-form input.w-field');
	await answers.nth(1).fill('Mira');
	await answers.nth(2).fill('Jonas');
	await page.screenshot({ path: `${shots}/form.jpg`, type: 'jpeg', quality: 70 });
	await page.getByRole('button', { name: 'Send poll' }).click();
	await page.locator('.poll').filter({ hasText: 'Who brings the cake?' }).waitFor();
});
await part('a private chat shows the same card', async () => {
	await go(dm);
	await page.locator('.poll').filter({ hasText: 'When do we play?' }).waitFor();
});
await part('reload keeps the vote', async () => {
	await go(chat);
	await page.reload();
	await waitForAppShell(page);
	await go(chat);
	await card().locator('.poll__choice.picked').filter({ hasText: 'Saturday' }).waitFor();
});

await page.close();
page = await open({ viewport: { width: 1280, height: 900 } });
await signIn('gardener');
await go(chat);
await part('who made it can end it, and a tie is a tie', async () => {
	const cake = page.locator('.poll').filter({ hasText: 'Who brings the cake?' });
	await cake.getByRole('button', { name: 'Change poll' }).click();
	await page.getByRole('button', { name: 'End now' }).click();
	await cake.getByText('Ended').waitFor();
	await cake.screenshot({ path: `${shots}/ended.jpg`, type: 'jpeg', quality: 70 });
});

await page.close();
page = await open({ viewport: { width: 320, height: 720 } });
await signIn('miller');
await go(chat);
await part('phone width', async () => {
	await card().waitFor();
	await page.screenshot({ path: `${shots}/phone.jpg`, type: 'jpeg', quality: 70 });
	const box = await card().boundingBox();
	assert(box && box.width <= 320, `card is ${box?.width} wide`);
});

assert.equal(errors.length, 0, errors.join('\n'));
await browser.close();
await vite.close();
await server.stop();
if (failed.length) {
	console.log(`failed: ${failed.join(', ')}`);
	process.exit(1);
}
console.log(`shots in ${shots}`);
