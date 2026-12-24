// One vote per account on a forum post, the way people meet it: your vote is there after a reload,
// the same button does nothing more, the other one switches it, a guest sees the score only, and the
// score says what came from AI accounts. The real app at desktop and phone width, on an empty server
// of its own (disposable-server.mjs). Set WABI_SMOKE_SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const password = 'Local-fixture-only-3200!';
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function ask(token, method, path, body, headers = {}) {
	const bearer = token ? { Authorization: token.startsWith('Bot ') ? token : `Bearer ${token}` } : {};
	const response = await fetch(`${backend}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...bearer, ...headers }, body: body && JSON.stringify(body) });
	return { status: response.status, data: await response.json().catch(() => ({})) };
}
async function ok(...request) {
	const { status, data } = await ask(...request);
	assert.ok(status < 300, `${request[1]} ${request[2]}: ${status} ${JSON.stringify(data)}`);
	return data;
}

try {
	const register = (username) => ok(null, 'POST', '/auth/register', { username, password });
	const owner = await register('owner_fixture'), member = await register('member_fixture'), other = await register('other_fixture');
	for (const person of [owner, member, other]) await ok(person.accessToken, 'POST', '/server-center/reception/complete', {});
	const { stepupToken } = await ok(owner.accessToken, 'POST', '/auth/stepup', { password });
	const room = (await ok(owner.accessToken, 'POST', '/channels', { name: 'garden-forum', channel_type: 'forum' })).id;
	for (const person of [member, other]) await ok(person.accessToken, 'POST', `/channels/${room}/join`, {});
	const threads = `/forum/${room}/threads`;
	const thread = (await ok(other.accessToken, 'POST', threads, { title: 'When do beans go out?', body: 'Made-up question.' })).post_id;
	const reply = (await ok(other.accessToken, 'POST', `${threads}/${thread}/posts`, { body: 'After the last frost.' })).post_id;
	const vote = (who, post, direction) => ok(who, 'POST', `${threads}/${thread}/posts/${post}/vote`, { direction });
	const bots = [];
	for (const username of ['helper-one', 'helper-two']) {
		const made = await ok(owner.accessToken, 'POST', '/bot/create', { username }, { 'X-Stepup-Token': stepupToken });
		const id = made.botUserId ?? made.userId ?? made.id, key = made.token ?? made.botToken;
		await ok(owner.accessToken, 'POST', '/bot/channel-access', { botUserId: id, channelId: room, allow: true }, { 'X-Stepup-Token': stepupToken });
		bots.push(`Bot ${key}`);
	}
	await vote(other.accessToken, thread, 'up');

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const errors = [];
	async function open(account, viewport, touch = false) {
		const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2, hasTouch: touch, isMobile: touch })).newPage();
		page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(90_000);
		page.on('pageerror', (error) => errors.push(error.message));
		await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
		}, { backend, account });
		return page;
	}
	/** The thread, opened by way of its room. */
	async function openThread(page) {
		await page.goto(origin);
		await waitForAppShell(page);
		const title = page.locator('.forum-post-list').getByText('When do beans go out?', { exact: true });
		for (let tries = 0; tries < 8 && !(await title.isVisible()); tries++) {
			const link = page.getByText('garden-forum', { exact: true }).first();
			if (!(await link.isVisible())) await page.getByRole('button', { name: /channels|rooms|menu/i }).first().click({ timeout: 2000 }).catch(() => {});
			await link.click({ timeout: 3000 }).catch(() => {});
			await title.waitFor({ timeout: 3000 }).catch(() => {});
		}
		await title.click();
		await page.locator('.forum-reply').waitFor();
	}
	const part = (page, name) => {
		const area = name === 'thread' ? page.locator('.forum-article') : page.locator('.forum-reply');
		return { up: area.locator('.forum-vote-btn').first(), down: area.locator('.forum-vote-btn').last(), note: area.locator('.forum-vote-source'), area };
	};
	/** Wait until this post shows a score and which button is pressed. */
	async function shows(page, name, score, pressed) {
		const { up, down } = part(page, name);
		await page.waitForFunction(({ up, score }) => up?.getAttribute('aria-label')?.includes(` ${score} point`), { up: await up.elementHandle(), score });
		assert.deepEqual([await up.getAttribute('aria-pressed'), await down.getAttribute('aria-pressed')], [String(pressed === 'up'), String(pressed === 'down')], `${name}: pressed`);
	}
	const shot = async (page, name) => { if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SHOTS, `${name}.png`) }); };

	for (const [size, viewport, account] of [['desktop', { width: 1440, height: 900 }, member], ['phone', { width: 390, height: 844 }, owner]]) {
		const page = await open(account, viewport, size === 'phone');
		await openThread(page);
		let sent = 0;
		page.on('request', (request) => { if (request.url().endsWith('/vote')) sent += 1; });
		const before = size === 'desktop' ? 1 : 0; // the first round leaves a vote down behind
		await shows(page, 'thread', before, null);
		await part(page, 'thread').up.click();
		await shows(page, 'thread', before + 1, 'up');
		await part(page, 'thread').up.click({ force: true });
		await part(page, 'reply').down.click();
		await shows(page, 'reply', size === 'desktop' ? -1 : -2, 'down');
		assert.equal(sent, 2, 'a second press of the same button is not sent');

		await openThread(page);
		await shows(page, 'thread', before + 1, 'up');
		await shows(page, 'reply', size === 'desktop' ? -1 : -2, 'down');
		await shot(page, `${size}-after-reload`);
		await part(page, 'thread').down.click();
		await shows(page, 'thread', before - 1, 'down');
		await openThread(page);
		await shows(page, 'thread', before - 1, 'down');
		assert.equal(await part(page, 'thread').note.count(), 0, 'nothing to say about people\'s votes');
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${size}: wider than the screen`);
		await page.context().close();
		console.log(`ok  ${size}: vote, reload, switch`);
	}

	// Both bots have no keeper but the owner, so they are one vote together. The server is killed in between.
	for (const bot of bots) await vote(bot, thread, 'up');
	const score = async () => { const post = (await ok(member.accessToken, 'GET', `${threads}/${thread}/posts`)).posts.find((entry) => entry.post_id === thread); return [post.votes_up, post.votes_down, post.ai_votes_up, post.my_vote]; };
	assert.deepEqual(await score(), [2, 2, 1, 'down']);
	if (server.restart) {
		await server.restart(async () => {});
		assert.deepEqual(await score(), [2, 2, 1, 'down'], 'after a kill and a new start');
	}
	for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
		await ok(owner.accessToken, 'PUT', `/server-center/ai-spaces/${room}`, { mode: 'ai' });
		const page = await open(member, viewport, size === 'phone');
		await openThread(page);
		await shows(page, 'thread', 0, 'down');
		await part(page, 'thread').note.filter({ hasText: '1 of these votes is from AI accounts.' }).waitFor();
		await shot(page, `${size}-ai-votes`);
		await ok(owner.accessToken, 'PUT', `/server-center/ai-spaces/${room}`, { mode: 'human' });
		await openThread(page);
		await shows(page, 'thread', -1, 'down');
		await part(page, 'thread').note.filter({ hasText: 'Votes from AI accounts are not counted in this human space.' }).waitFor();
		assert.equal((await ask(bots[0], 'POST', `${threads}/${thread}/posts/${thread}/vote`, { direction: 'down' })).status, 403);
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${size}: wider than the screen`);
		await shot(page, `${size}-human-space`);
		await page.context().close();
		console.log(`ok  ${size}: AI votes counted, and left out in a human space`);
	}
	assert.deepEqual(errors, []);
	console.log('PASS forum votes');
} finally {
	await browser?.close(); await vite?.close(); await server.stop();
}
