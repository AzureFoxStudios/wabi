/**
 * Every folder has its own + in the real app, so a long list needs no way up: the new room lands in
 * that folder, and it is seen right away, also when the folder was closed.
 *   WABI_SMOKE_SERVER_BINARY=… node scripts/folder-add-browser-smoke.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-folder-add-`);
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body) {
	const response = await fetch(server.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	// The server takes only so many at once.
	if (response.status === 429) { await new Promise((done) => setTimeout(done, 400)); return api(path, token, body); }
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
await api('/api/auth/register', null, { username: 'visitor', handle: 'visitor', password });
const room = async (name, channel_type, parent_id) => {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type, parent_id });
	return made.channel?.id ?? made.id;
};
const folders = {};
for (const folder of ['Beds', 'Tools', 'Harvest']) {
	folders[folder] = await room(folder, 'category');
	for (let number = 1; number <= 9; number += 1) await room(`${folder.toLowerCase()}-${number}`, 'text', folders[folder]);
}

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
let page;
const signIn = async (name, device) => {
	page = await (await browser.newContext({ reducedMotion: 'reduce', ...device })).newPage();
	page.setDefaultTimeout(30_000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
};
const row = (folder) => page.locator(`.channel-sidebar .category-row[data-folder-id="${folders[folder]}"]`);
const add = (folder) => row(folder).getByRole('button', { name: `New channel in ${folder}` });
const form = () => page.locator('.new-channel-form');
/** The folder the form is about to put the room in. */
const picked = async () => (await form().getByRole('button', { name: /^Folder/ }).locator('.w-select__value').innerText()).trim();
const close = async () => { await page.getByRole('button', { name: 'Cancel' }).click(); await form().waitFor({ state: 'detached' }); };
/** In the list, and not above or below the part of it that shows. */
const seen = async (name, folder) => {
	const made = page.locator(`.category-channels[data-category-id="${folders[folder]}"] [data-channel-id]`, { hasText: name });
	await made.waitFor();
	const inside = await made.evaluate((element) => {
		const one = element.getBoundingClientRect(), list = element.closest('.channel-list').getBoundingClientRect();
		return one.top >= list.top - 1 && one.bottom <= list.bottom + 1;
	});
	assert(inside, `${name} is out of sight`);
};
const middle = async (locator) => { const box = await locator.boundingBox(); return box.x + box.width / 2; };

try {
	await signIn('gardener', { viewport: { width: 1200, height: 620 } });
	await add('Harvest').waitFor();
	const top = await middle(page.locator('.sb-sec-add'));
	for (const folder of Object.keys(folders)) {
		assert(Math.abs(await middle(add(folder)) - top) <= 1, `the + of ${folder} stands beside the one of CHANNELS`);
		const [name, count, key] = await Promise.all(['.category-name', '.category-count', '.category-add'].map((part) => row(folder).locator(part).boundingBox()));
		assert(name.x + name.width <= count.x && count.x + count.width <= key.x, `${folder}: name, number and + overlap`);
	}
	await page.screenshot({ path: `${shots}/1-list.png` });
	ok('every folder has a + in one line with the one of CHANNELS');

	await row('Harvest').locator('.category-toggle').click();
	assert.equal(await row('Harvest').locator('.category-toggle').getAttribute('aria-expanded'), 'false');
	await add('Harvest').click();
	await form().waitFor();
	assert.equal(await picked(), 'Harvest');
	await form().locator('#create-channel-name').fill('pumpkins');
	await page.screenshot({ path: `${shots}/2-form.png` });
	await page.getByRole('button', { name: 'Create channel' }).click();
	await form().waitFor({ state: 'detached' });
	await seen('pumpkins', 'Harvest');
	await page.screenshot({ path: `${shots}/3-made.png` });
	ok('the new room is in the folder, which opened, and it is in sight');

	await row('Beds').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'New channel in this folder' }).click();
	await form().waitFor();
	assert.equal(await picked(), 'Beds');
	await close();
	await page.locator('.sb-sec-add').click();
	await page.getByRole('menuitem', { name: 'New channel' }).click();
	await form().waitFor();
	assert.match(await picked(), /^No folder/);
	await close();
	ok('the menu of a folder does the same, and the + of CHANNELS is for no folder');
	await page.context().close();

	await signIn('gardener', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	if (!await page.locator('.channel-sidebar-container.mobile-visible').count()) await page.locator('.mnav-tab[data-nav="channels"]').tap();
	await add('Tools').waitFor();
	const key = await add('Tools').boundingBox();
	assert(key.width >= 44 && key.height >= 40, `too small for a thumb: ${JSON.stringify(key)}`);
	assert(Math.abs(await middle(add('Tools')) - await middle(page.locator('.sb-sec-add'))) <= 1);
	await page.screenshot({ path: `${shots}/4-phone.png` });
	await add('Tools').tap();
	await form().waitFor();
	assert.equal(await picked(), 'Tools');
	ok('on a phone too');
	await page.context().close();

	await signIn('visitor', { viewport: { width: 1200, height: 620 } });
	await row('Beds').waitFor();
	assert.equal(await page.locator('.category-add').count(), 0);
	ok('who may not make rooms has no +');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ shots }));
} catch (error) {
	await page?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.log(shots, errors);
	throw error;
} finally {
	await browser.close();
	await vite.close();
	await server.stop();
}
