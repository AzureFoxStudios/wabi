// A project opens with its board; its other pages, the table and the dialog of a card come when somebody opens them
// (src/lib/laterPart.ts). On a weak line such a piece takes its time or gets lost: the page says so, the button
// brings it, and nothing else of the project stops. It starts an empty server of its own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body) {
	const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const { accessToken: token } = await api('/api/auth/register', null, { username: 'Mina', handle: 'mina', password });
const made = await api('/api/channels', token, { name: 'Market stall', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/projects/${room}/tasks`, token, { operationId: randomUUID(), title: 'Pack the van', status: 'todo', priority: 'medium', description: 'Heavy things first' });

// On 127.0.0.1 the app keeps no offline copy, so the last part uses a made-up name that the browser treats as secure.
const secure = `http://wabi.test:${new URL(base).port}`;
const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || process.env.WABI_SMOKE_CHROMIUM_PATH || chromium.executablePath(), args: ['--no-proxy-server', '--host-resolver-rules=MAP wabi.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${secure}`] });
// Without the offline copy, which has every piece already.
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
/** What happens to files of the app that are asked for now. */
let line = 'good', held = [];
const files = [];
await page.route('**/_app/immutable/**', async (route) => {
	files.push(route.request().url().split('/').at(-1));
	if (line === 'slow') await new Promise((go) => held.push(go));
	if (line === 'lost') return route.abort();
	return route.continue();
});
const goOn = () => { line = 'good'; for (const go of held.splice(0)) go(); };
const board = page.locator('.shared-project-board');
const tabs = page.locator('.project-tabs');
const dialog = page.getByRole('dialog').filter({ has: page.locator('#card-description') });
async function open() {
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		await page.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await board.locator('.kanban-card').first().waitFor();
}
const view = (name) => board.getByRole('button', { name, exact: true });

try {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('Mina', { timeout: 60_000 });
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	await open();

	// Pressed before its dialog could come by itself: the card says that it is on its way, and can be closed.
	line = 'slow';
	await board.locator('.card-open').first().click();
	const waiting = page.getByRole('dialog', { name: 'Edit card' });
	await waiting.locator('[role="progressbar"]').waitFor();
	assert.equal(await dialog.count(), 0);
	await page.keyboard.press('Escape');
	await waiting.waitFor({ state: 'detached' });
	await board.locator('.card-open').first().click();
	await waiting.waitFor();
	goOn();
	await dialog.waitFor();
	assert.equal(await dialog.locator('#card-description').inputValue(), 'Heavy things first');
	assert.equal(await page.getByRole('dialog').count(), 1, 'the card that waited is still behind the real one');
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	ok('a card whose dialog is still on its way says so, and then opens');

	line = 'lost';
	await view('Table').click();
	const again = board.getByRole('button', { name: 'Retry' });
	await again.waitFor();
	await view('Cards').click();
	await board.locator('.kanban-card').first().waitFor();
	line = 'good';
	await view('Table').click();
	await board.getByRole('table').first().waitFor();
	await view('Cards').click();
	ok('a table that got lost leaves the cards alone and comes with the next press');

	line = 'lost';
	await tabs.getByRole('button', { name: 'Calendar', exact: true }).click();
	const retry = page.locator('.project-content').getByRole('button', { name: 'Retry' });
	await retry.waitFor();
	line = 'good';
	await retry.click();
	await page.locator('.project-content .pcal').waitFor();
	await retry.waitFor({ state: 'detached' });
	ok('a page that got lost comes with the button');

	line = 'slow';
	await page.getByRole('button', { name: 'Search project' }).click();
	await page.getByRole('dialog').locator('[role="progressbar"]').waitFor();
	await page.keyboard.press('Escape');
	await page.getByRole('dialog').waitFor({ state: 'detached' });
	goOn();
	await page.getByRole('button', { name: 'Search project' }).click();
	await page.getByRole('dialog').locator('input[type="search"]').waitFor();
	await page.waitForFunction(() => document.activeElement?.matches('[role="dialog"] input[type="search"]'));
	await page.keyboard.press('Escape');
	await page.getByRole('dialog').waitFor({ state: 'detached' });
	ok('the search can be closed while it is on its way, and opens with the cursor in its field');

	// Seen once, a page is there at once, whatever the line does.
	await tabs.getByRole('button', { name: 'Board', exact: true }).click();
	await board.locator('.kanban-card').first().waitFor();
	line = 'lost';
	files.length = 0;
	await tabs.getByRole('button', { name: 'Calendar', exact: true }).click();
	await page.locator('.project-content .pcal').waitFor();
	assert.deepEqual(files, []);
	ok('a page somebody has seen is not fetched again');

	// With the offline copy a piece nobody has opened yet comes without any line.
	const second = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
	const away = await second.newPage();
	away.setDefaultTimeout(15_000);
	await away.goto(secure);
	await away.locator('input[autocomplete="username"]').first().fill('Mina', { timeout: 60_000 });
	await away.locator('input[type="password"]').first().fill(password);
	await away.keyboard.press('Enter');
	await waitForAppShell(away);
	assert(await away.evaluate(() => isSecureContext), `the page at ${away.url()} is no secure one, so it keeps no offline copy`);
	const copied = () => away.evaluate(async () => {
		const list = await fetch('/precache-manifest.json').then((response) => response.json());
		const name = (await caches.keys()).find((key) => key.startsWith('app-assets-'));
		return Boolean(navigator.serviceWorker?.controller && name && (await (await caches.open(name)).keys()).length >= list.assets.length);
	});
	for (const end = Date.now() + 120_000; !(await copied()); await away.waitForTimeout(500)) assert(Date.now() < end, 'the offline copy did not get ready');
	for (let tries = 0; tries < 6 && !(await away.locator('.project-tabs').isVisible()); tries++) {
		await away.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await away.locator('.project-tabs').waitFor({ timeout: 3000 }).catch(() => {});
	}
	await away.locator('.kanban-card').first().waitFor();
	await second.setOffline(true);
	await away.locator('.project-tabs').getByRole('button', { name: 'Calendar', exact: true }).click();
	await away.locator('.project-content .pcal').waitFor();
	await second.close();
	ok('offline, a page nobody has opened yet comes from the offline copy');
	assert.deepEqual(errors, []);
} catch (error) {
	if (process.env.WABI_SMOKE_SCREENSHOTS) await page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/on-demand-failed.png` }).catch(() => {});
	throw error;
} finally {
	await browser.close();
	await server.stop?.();
}
