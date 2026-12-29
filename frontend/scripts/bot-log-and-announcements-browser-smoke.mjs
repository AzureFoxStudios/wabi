// What a bot did (Admin › AI), the mark on a bot that is switched off, where a bot may post without
// being called, and making an Announcements channel, in the real app at desktop and phone width. It starts an empty server of its own: see
// disposable-server.mjs. Set WABI_SMOKE_SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { runInPage, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const password = 'Local-fixture-only-3200!';
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function ask(token, method, path, body, headers = {}) {
	const bearer = token ? { Authorization: token.startsWith('Bot ') ? token : `Bearer ${token}` } : {};
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...bearer, ...headers },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, data: await response.json().catch(() => ({})) };
}
async function ok(...request) {
	const { status, data } = await ask(...request);
	assert.ok(status < 300, `${request[1]} ${request[2]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
const shot = async (page, name) => {
	if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SHOTS, `${name}.png`) });
};

try {
	const register = (username) => ok(null, 'POST', '/auth/register', { username, password });
	const owner = await register('owner_fixture'), member = await register('member_fixture');
	for (const account of [owner, member]) await ok(account.accessToken, 'POST', '/server-center/reception/complete', {});
	const stepup = async () => ({ 'X-Stepup-Token': (await ok(owner.accessToken, 'POST', '/auth/stepup', { password })).stepupToken });
	const bot = async (username) => {
		const made = await ok(owner.accessToken, 'POST', '/bot/create', { username }, await stepup());
		return { id: made.botUserId, key: `Bot ${made.botToken}` };
	};
	const wren = await bot('wren_fixture'), finch = await bot('finch_fixture');
	await ok(owner.accessToken, 'POST', '/bot/disable', { botUserId: finch.id }, await stepup());
	const room = await ok(owner.accessToken, 'POST', '/channels', { name: 'porch-fixture', channel_type: 'text' });
	const news = await ok(owner.accessToken, 'POST', '/channels', { name: 'headlines-fixture', channel_type: 'forum' });
	for (const { id } of [room, news]) await ok(owner.accessToken, 'POST', '/bot/channel-access', { botUserId: wren.id, channelId: id, allow: true }, await stepup());
	// A private chat between the member and the bot.
	const listener = io(backend, { auth: { token: member.accessToken }, transports: ['websocket'], forceNew: true });
	await new Promise((resolve, reject) => { listener.once('connect', resolve); listener.once('connect_error', reject); });
	const chat = new Promise((resolve) => listener.once('dm-created', resolve));
	listener.emit('create-dm', { targetUserId: `user-${wren.id}` });
	const { channelId } = await chat;
	listener.close();
	// More lines than one page of the log, one of them about that private chat.
	const earlier = Array.from({ length: 105 }, (_, index) => JSON.stringify({ atMicros: 1_760_000_000_000_000 + index * 60_000_000, botUserId: wren.id, event: 'post', channelId: room.id, messageId: `fixture-${index}` })).join('\n');
	await server.restart(async (data) => {
		const file = join(data, 'bot_audit.jsonl');
		await writeFile(file, `${earlier}\n${await readFile(file, 'utf8')}${JSON.stringify({ atMicros: Date.now() * 1000, botUserId: wren.id, event: 'post_refused', channelId, actorUserId: member.user.id, reason: `Forbidden: fixture in ${channelId}` })}\n`);
	});
	const lines = (await ok(owner.accessToken, 'GET', `/bot/audit?botUserId=${wren.id}&limit=1000`)).entries;
	assert.ok(lines.length > 100, `only ${lines.length} lines in the log`);
	assert.ok(lines.some((line) => line.privateChat) && !JSON.stringify(lines).includes(channelId));

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	async function open(account) {
		const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
		const page = await context.newPage();
		page.setDefaultTimeout(15_000);
		page.setDefaultNavigationTimeout(90_000);
		await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		}, { backend, account });
		await page.goto(address, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		return page;
	}
	const language = (page, code) => runInPage(page, (code) => import('/src/lib/i18n/index.ts').then((i18n) => i18n.setAppLocale(code)), code);
	const noSideways = async (page, where) => assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${where} runs off the side`);

	// ---- An Announcements channel -----------------------------------------------------------
	const memberPage = await open(member), ownerPage = await open(owner);
	const form = ownerPage.locator('.create-channel-dialog');
	const newChannel = () => ownerPage.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'announcement' } })));
	await newChannel();
	await form.locator('.create-kind-means', { hasText: 'Everyone can read, only moderators and above post' }).waitFor();
	assert.ok(await form.getByRole('radio', { name: 'Announcements' }).isChecked());
	await form.locator('#create-channel-name').fill('news-fixture');
	await shot(ownerPage, 'new-announcements');
	await form.getByRole('button', { name: 'Create channel' }).click();
	await form.waitFor({ state: 'detached' });
	await memberPage.getByText('news-fixture').first().waitFor();
	const announcements = (await ok(owner.accessToken, 'GET', '/channels')).channels.find((channel) => channel.name === 'news-fixture');
	assert.equal(announcements.channel_type ?? announcements.type, 'announcement');
	await memberPage.getByText('news-fixture').first().click();
	await memberPage.getByText('Only moderators and above post in this announcement channel.', { exact: false }).waitFor();
	await shot(memberPage, 'announcements-member');
	assert.equal((await ask(member.accessToken, 'POST', '/messages', { channel_id: announcements.id, content: 'fixture' })).status, 403);
	await memberPage.context().close();

	// ---- What a bot did ----------------------------------------------------------------------
	await runInPage(ownerPage, () => import('/src/lib/adminNavigationState.ts').then((admin) => admin.openAdminSection('ai')));
	const log = ownerPage.locator('.bot-log');
	await log.locator('summary').click();
	const choice = log.locator('select');
	await choice.locator('option', { hasText: 'finch_fixture (switched off)' }).waitFor({ state: 'attached' });
	await choice.selectOption({ label: 'wren_fixture' });
	await log.locator('li').nth(99).waitFor();
	assert.equal(await log.locator('li').count(), 100);
	await log.getByRole('button', { name: 'Show more' }).click();
	await log.locator('li').nth(100).waitFor();
	assert.equal(await log.locator('li').count(), lines.length);
	const words = await log.innerText();
	assert.ok(words.includes('in a private chat') && !words.includes(channelId) && !words.includes('member_fixture'), 'the log names the private chat');
	assert.ok(words.includes('#porch-fixture') && !/my_ai\.|bot_log\./.test(words));
	const times = await log.locator('time').evaluateAll((all) => all.map((time) => time.dateTime));
	assert.deepEqual(times, [...times].sort().reverse(), 'newest first');
	await log.locator('summary').scrollIntoViewIfNeeded();
	await shot(ownerPage, 'bot-log');
	await choice.selectOption({ label: 'finch_fixture (switched off)' });
	await log.getByText('Was switched off · by you', { exact: false }).waitFor();
	// The table has the AIs that are there; one that was switched off is only in the log.
	const table = ownerPage.locator('.ai-table'), question = ownerPage.getByRole('alertdialog');
	await table.getByRole('button', { name: 'Settings of wren_fixture' }).click();
	assert.equal(await table.getByText('finch_fixture').count(), 0);

	// ---- Where it may post without being called ----------------------------------------------
	const headline = (title) => ask(wren.key, 'POST', `/forum/${news.id}/threads`, { title, body: 'fixture' });
	for (let n = 1; n <= 10; n++) assert.equal((await headline(`headline ${n}`)).status, 200, `headline ${n}`);
	assert.equal((await headline('one more')).status, 403, 'a bot that writes alone does not wait');
	const uncalled = async () => (await ok(owner.accessToken, 'GET', `/bot/channel-access?botUserId=${wren.id}`)).channels.filter((channel) => channel.rights === 'unasked').map((channel) => channel.name);
	const right = (name) => table.getByRole('button', { name: new RegExp(`^#${name}: `) });
	const choose = async (name, wanted) => { await right(name).click(); await ownerPage.getByRole('menuitemradio', { name: wanted }).click(); };
	await right('news-fixture').click();
	assert.deepEqual(await ownerPage.getByRole('menuitemradio').evaluateAll((all) => all.map((one) => one.innerText.split('\n')[0].trim())), ['Off', 'Read only', 'Can post'], 'nobody posts announcements on its own');
	await ownerPage.keyboard.press('Escape');
	await choose('headlines-fixture', /^Posts on its own/);
	await table.getByRole('button', { name: 'Save 1 change' }).click();
	await question.locator('input[type="password"]').fill(password);
	await ownerPage.keyboard.press('Enter');
	await table.getByText('Saved.', { exact: true }).waitFor();
	assert.deepEqual(await uncalled(), ['headlines-fixture']);
	assert.equal((await headline('one more')).status, 200, 'the news go on');
	await table.locator('.rooms').scrollIntoViewIfNeeded();
	await shot(ownerPage, 'bot-posting');
	// By the keyboard, and with the focus still there for the way back.
	await right('porch-fixture').focus();
	await ownerPage.keyboard.press('Enter');
	await ownerPage.getByRole('menuitemradio', { name: /^Can post/ }).waitFor();
	await ownerPage.keyboard.press('ArrowUp');
	await ownerPage.keyboard.press('Enter');
	await table.getByRole('button', { name: '#porch-fixture: Read only' }).waitFor();
	assert.equal(await right('porch-fixture').evaluate((node) => node === document.activeElement), true, 'the keyboard keeps its place');
	// What the server does not take is said, and the choice goes back to what is saved.
	await ownerPage.route('**/api/bot/ais/rights', (route) => route.fulfill({ status: 403, json: { error: 'fixture' } }));
	await table.getByRole('button', { name: 'Save 1 change' }).click();
	await table.getByText('#porch-fixture: Only the server owner can do this.').waitFor();
	await table.getByRole('button', { name: '#porch-fixture: Can post' }).waitFor();
	await ownerPage.unroute('**/api/bot/ais/rights');

	await ownerPage.setViewportSize({ width: 390, height: 780 });
	for (const [code, title] of [['es', 'Qué hizo un bot'], ['th', 'บอตทำอะไรไปบ้าง'], ['en', 'What a bot did']]) {
		await language(ownerPage, code);
		await log.getByText(title).first().waitFor();
		await noSideways(ownerPage, `the bot log in ${code}`);
		await log.scrollIntoViewIfNeeded();
		await shot(ownerPage, `bot-log-phone-${code}`);
		await table.locator('.rooms').scrollIntoViewIfNeeded();
		await noSideways(ownerPage, `the rooms of a bot in ${code}`);
		await shot(ownerPage, `bot-posting-phone-${code}`);
	}
	await runInPage(ownerPage, () => import('/src/lib/layoutStore.ts').then(({ layoutStore }) => layoutStore.setCenterPanelView('chat')));
	for (const [code, hint] of [['es', 'Todos pueden leer'], ['th', 'ทุกคนอ่านได้'], ['en', 'Everyone can read']]) {
		await language(ownerPage, code);
		await newChannel();
		await form.locator('.create-kind-means', { hasText: hint }).waitFor();
		await ownerPage.waitForTimeout(300); // the dialog fades in
		assert.deepEqual(await form.locator('.create-kind-name').evaluateAll((names) => names.filter((name) => name.scrollWidth > name.clientWidth + 1).map((name) => name.textContent)), [], `a kind runs out of its card in ${code}`);
		await noSideways(ownerPage, `the new channel form in ${code}`);
		await shot(ownerPage, `new-announcements-phone-${code}`);
	}
	console.log('Bot log and announcements: the owner reads what a bot did without learning which private chat it was in, sees which bot is switched off, lets one post on its own in one channel, and makes a channel only staff post in.');
} catch (error) {
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) await shot(page, `failed-${index}`).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
