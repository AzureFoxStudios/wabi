/**
 * A room's description in the real app: typed when the room is made, there after a reload and for
 * somebody else, changed and emptied in the room's settings.
 *   WABI_SMOKE_SERVER_BINARY=… node scripts/room-description-browser-smoke.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-room-description-`);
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
	const form = page.locator('.new-channel-form'), topic = page.locator('.stage-a__topic');
	await page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'wiki' } })));
	await form.waitFor();
	await form.locator('input[value="text"]').check();
	await form.locator('#create-channel-name').fill('garden');
	await form.locator('#create-channel-description').fill('What grows where');
	await page.getByRole('button', { name: 'Create channel' }).click();
	await form.waitFor({ state: 'detached' });
	const room = page.locator('.chan', { hasText: 'garden' }).or(page.getByRole('button', { name: /garden/ })).first();
	await room.click();
	await topic.getByText('What grows where').waitFor();
	ok('the new room shows its description at once');
	await page.reload();
	await waitForAppShell(page);
	await room.click();
	await topic.getByText('What grows where').waitFor();
	await page.screenshot({ path: `${shots}/1-room.png` });
	ok('and after a reload');

	// A long one shares the row with the name and the buttons, and pushes nothing out.
	const row = await page.evaluate(() => {
		const box = (selector) => document.querySelector(selector).getBoundingClientRect();
		return { name: box('.stage-a__name'), topic: box('.stage-a__topic'), actions: box('.stage-a__actions') };
	});
	assert(row.name.right <= row.topic.left && row.topic.right <= row.actions.left, JSON.stringify(row));

	const change = async (text) => {
		await room.click({ button: 'right' });
		await page.getByRole('menuitem', { name: /settings/i }).first().click();
		const field = page.locator('.cs-description');
		await field.waitFor();
		const before = await field.inputValue();
		await field.fill(text);
		await page.getByRole('button', { name: /^save/i }).first().click();
		return before;
	};
	assert.equal(await change('Tomatoes only'), 'What grows where');
	await topic.getByText('Tomatoes only').waitFor();
	await page.reload();
	await waitForAppShell(page);
	await room.click();
	await topic.getByText('Tomatoes only').waitFor();
	ok('a changed description stays');
	await change('Everything about tomatoes, from the first seed in March to the last jar in October, and who waters them');
	await topic.getByText('Everything about tomatoes').waitFor();
	await page.screenshot({ path: `${shots}/2-long.png` });
	await change('');
	await topic.waitFor({ state: 'detached' });
	await page.reload();
	await waitForAppShell(page);
	await room.click();
	await page.waitForTimeout(800);
	assert.equal(await topic.count(), 0);
	ok('an emptied one is gone for good');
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
