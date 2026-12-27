/**
 * Reading a long thread in the real app: it opens at the first unread reply, else at the top of the
 * last one, the keys go from post to post, and a reply that arrives moves nothing.
 *   WABI_SMOKE_SERVER_BINARY=… node scripts/forum-jumps-browser-smoke.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-forum-jumps-`);
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body) {
	const response = await fetch(server.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener');
await register('mira');
const made = await api('/api/channels', owner.accessToken, { name: 'talk', channel_type: 'forum' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const started = await api(`/api/forum/${room}/threads`, owner.accessToken, { title: 'Watering', body: 'How often?' });
const thread = started.thread_id ?? started.threadId ?? started.post?.thread_id ?? started.thread?.thread_id;
const long = (name) => `${name} begins. ${'The soil should be dark and loose. '.repeat(70)}`;
const reply = (name) => api(`/api/forum/${room}/threads/${thread}/posts`, owner.accessToken, { body: long(name) });
for (const name of ['First', 'Second', 'Third']) await reply(name);

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' })).newPage();
page.setDefaultTimeout(30_000);
page.on('pageerror', (error) => errors.push(error.message));
try {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('mira');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	const open = async () => {
		await page.getByText('talk', { exact: true }).first().click();
		await page.getByText('Watering').first().click();
		await page.locator('.jumps__keys').waitFor();
		await page.waitForTimeout(300);
	};
	/** How far under the upper edge of the pane a reply begins. */
	const top = (name) => page.locator('.forum-reply', { hasText: `${name} begins` }).evaluate((post) => post.getBoundingClientRect().top - document.querySelector('.forum-reading-content').getBoundingClientRect().top);
	const at = async (name, line = 0) => { const far = await top(name); assert.ok(far > 4 + line && far < 12 + line * 2, `${name} should begin at the upper edge, is ${far}`); };
	const next = page.getByRole('button', { name: 'Next post' }), previous = page.getByRole('button', { name: 'Previous post' });
	const place = () => page.locator('.forum-reading-content').evaluate((pane) => pane.scrollTop);

	await open();
	assert.equal(await place(), 0);
	assert.equal(await page.locator('.forum-new-line').count(), 0);
	assert.equal(await previous.isDisabled(), true);
	ok('a thread never opened before starts at its beginning');
	await next.click(); await at('First');
	await next.click(); await at('Second');
	await previous.click(); await at('First');
	await page.locator('.forum-reading-content').evaluate((pane) => { pane.scrollTop += 200; });
	await previous.click(); await at('First');
	await previous.click();
	assert.equal(await place(), 0);
	ok('the keys go to the top of the next and the previous post');

	await page.reload();
	await waitForAppShell(page);
	await open(); await at('Third', 12);
	assert.equal(await page.locator('.forum-new-line').count(), 1);
	await page.screenshot({ path: `${shots}/1-new.png` });
	ok('it opens again at the first unread reply, with a line above it');
	const before = await place();
	await reply('Fourth');
	await page.locator('.jumps').getByText('1 new').waitFor();
	assert.equal(await place(), before);
	await page.screenshot({ path: `${shots}/2-arrived.png` });
	ok('a reply that arrives moves nothing and is counted');
	await page.locator('.jumps').getByText('1 new').click(); await at('Fourth');
	// An instant scroll changes geometry before the browser dispatches scroll.
	// The unread counter only changes after that event and the Svelte update.
	await page.locator('.jumps .w-btn').waitFor({ state: 'detached', timeout: 3000 });
	assert.equal(await page.locator('.jumps .w-btn').count(), 0);

	await page.reload();
	await waitForAppShell(page);
	await open(); await at('Fourth');
	assert.equal(await page.locator('.forum-new-line').count(), 0);
	ok('with nothing new it opens at the top of the last reply');
	await page.locator('.forum-reading-content').evaluate((pane) => { pane.scrollTop = pane.scrollHeight; });
	await next.click();
	await page.locator('.forum-composer-textarea').waitFor();
	await page.screenshot({ path: `${shots}/3-reply.png` });
	ok('after the last reply the key opens the reply box');
	await page.setViewportSize({ width: 390, height: 780 });
	await page.waitForTimeout(500);
	await page.screenshot({ path: `${shots}/4-phone.png` });
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ shots }));
} catch (error) {
	await page.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.log(shots, errors);
	throw error;
} finally {
	await browser.close();
	await vite.close();
	await server.stop();
}
