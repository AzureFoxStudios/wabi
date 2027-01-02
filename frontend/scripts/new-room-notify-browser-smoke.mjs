/**
 * Making a room in the real app: its maker is notified about it unless the switch is turned off,
 * and rooms switched on before stay on.
 *   WABI_SMOKE_SERVER_BINARY=… node scripts/new-room-notify-browser-smoke.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-new-room-`);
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
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const listed = async () => (await (await fetch(server.origin + '/api/push/channels', { headers: { Authorization: `Bearer ${owner.accessToken}` } })).json()).enabled;

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const page = await (await browser.newContext({ viewport: { width: 1200, height: 1100 }, reducedMotion: 'reduce' })).newPage();
page.setDefaultTimeout(30_000);
page.on('pageerror', (error) => errors.push(error.message));
try {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('gardener');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	const form = page.locator('.new-channel-form'), notify = form.locator('.create-notify input');
	let starting = true, tries = 0;
	const make = async (name, kind, before = async () => {}) => {
		const ask = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'wiki' } })));
		await ask();
		// Right after the start of a slow computer the rooms may not listen yet. Later once has to be enough.
		for (; starting && !(await form.waitFor({ timeout: 3000 }).then(() => true, () => false)) && tries < 10; tries += 1) await ask();
		starting = false;
		await form.waitFor();
		await form.locator(`input[value="${kind}"]`).check();
		await form.locator('#create-channel-name').fill(name);
		await before();
		await page.getByRole('button', { name: 'Create channel' }).click();
		await form.waitFor({ state: 'detached' });
		await page.waitForTimeout(700);
	};
	await make('news', 'text', async () => { assert.equal(await notify.isChecked(), true); await notify.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/1-form.png` }); });
	const [first, ...none] = await listed();
	assert.ok(first); assert.equal(none.length, 0);
	ok('a new room notifies its maker');
	await make('quiet', 'forum', () => notify.uncheck());
	assert.deepEqual(await listed(), [first]);
	ok('not when the switch is turned off');
	await make('talk', 'forum', async () => assert.equal(await notify.isChecked(), true));
	const both = await listed();
	assert.equal(both.length, 2); assert.ok(both.includes(first));
	ok('the switch is on again for the next room, and earlier rooms stay on');
	await make('manual', 'wiki', async () => assert.equal(await notify.count(), 0));
	assert.equal((await listed()).length, 2);
	ok('a wiki, which sends nothing, has no switch');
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
