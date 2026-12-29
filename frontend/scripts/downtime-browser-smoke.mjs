// "This server goes down for an update": the owner says it in Server Center, and the machine says it
// with scripts/going-down.sh. Everybody who is here sees when, also who comes later. While the server
// is away the badge says that it is the update; when it is back, all of it is gone. A server that is
// not back in time is offline like any other. The real app, two people and a disposable server that
// really stops and starts.
//
//   node scripts/downtime-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs). WABI_E2E_SHOTS names the folder the
// pictures go into.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const freePort = () => new Promise((resolve) => {
	const listener = net.createServer().listen(0, '127.0.0.1', () => { const { port } = listener.address(); listener.close(() => resolve(port)); });
});
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-downtime-shots-`);
const door = { WABI_OPERATOR_SECRET: `${randomUUID()}${randomUUID()}`, WABI_OPERATOR_PORT: String(await freePort()) };
const server = await emptyServer({ files: {}, env: door });
const base = server.origin;
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
const goingDown = (...args) => promisify(execFile)(fileURLToPath(new URL('../../scripts/going-down.sh', import.meta.url)), args, { env: { PATH: process.env.PATH, ...door } });
async function api(path, token, body) {
	const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	assert(response.ok, `${path}: ${response.status}`);
	return response.json();
}
const password = randomUUID();
for (const name of ['gardener', 'neighbour']) {
	const { accessToken } = await api('/api/auth/register', null, { username: name, handle: name, password });
	await api('/api/server-center/reception/complete', accessToken, {});
}

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
async function signIn(name, viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(15_000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.clock.install();
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	return page;
}
const shot = (page, name) => page.screenshot({ path: `${shots}/${name}.png` });
const notice = (page) => page.getByText(/^Down for an update at \d/);
const badge = (page) => page.locator('.badge-region .badge');
const gone = (what) => what.waitFor({ state: 'detached' });

const owner = await signIn('gardener', { width: 1440, height: 900 });
const member = await signIn('neighbour', { width: 390, height: 844 });
const panel = owner.locator('.sc-panel', { has: owner.getByRole('heading', { name: 'Before an update' }) });

try {
	await owner.getByRole('button', { name: 'Settings', exact: true }).first().click();
	const settings = owner.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tablist').getByRole('tab', { name: 'Admin', exact: true }).click();
	await settings.locator('.admin-destination').first().click();
	await owner.getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'Diagnostics', exact: true }).click();
	await panel.scrollIntoViewIfNeeded();
	await shot(owner, '1-owner');
	await panel.getByRole('button', { name: /^Down in/ }).click();
	await owner.getByRole('menuitemradio', { name: '10 min' }).click();
	await panel.getByRole('button', { name: 'Tell everyone' }).click();
	await panel.getByText(/^Everyone was told: down at \d.*, back by \d/).waitFor();
	await notice(owner).waitFor();
	await notice(member).waitFor();
	await member.getByText(/^Back by \d.*reconnects by itself\.$/).waitFor();
	const words = await notice(member).textContent();
	for (const page of [owner, member]) {
		const box = await page.locator('.downtime .w-notice').boundingBox();
		assert(box.x >= 0 && box.x + box.width <= page.viewportSize().width && box.height < 90, `the notice is slim and fits: ${JSON.stringify(box)}`);
	}
	// The bar of the channel stays in reach.
	await member.getByRole('button', { name: /^Search/ }).first().click({ trial: true });
	await shot(owner, '2-owner-told');
	await shot(member, '2-member-told');
	ok('the owner tells everyone, on a computer and a phone');

	const late = await signIn('neighbour', { width: 1024, height: 768 });
	await notice(late).waitFor();
	assert.equal(await notice(late).textContent(), words);
	ok('somebody who opens Wabi later is told the same');

	await member.locator('.downtime').getByRole('button', { name: 'Close' }).click();
	await gone(notice(member));
	assert(await notice(late).isVisible());
	ok('closing it closes it here only');

	await panel.getByRole('button', { name: 'Take it back' }).click();
	await gone(notice(late));
	await gone(notice(owner));
	await panel.getByRole('button', { name: 'Tell everyone' }).waitFor();
	ok('the owner takes it back');
	await late.context().close();

	const { stdout } = await goingDown('0', '5');
	assert.match(stdout, /^Everyone was told: down in 0 minutes, back within 5 minutes/);
	await notice(owner).waitFor();
	await notice(member).waitFor();
	ok('scripts/going-down.sh tells everyone too');

	await server.restart(async () => {
		for (const page of [owner, member]) {
			await badge(page).getByText(/^Updating · back by \d/).waitFor();
			assert.equal(await page.locator('.offline-line').count(), 0, 'no red line');
			assert.equal(await page.locator('.badge--loud').count(), 0, 'no red label');
			await gone(notice(page));
			// Not even for a moment when the server is back.
			await page.evaluate(() => {
				const place = document.querySelector('.downtime');
				window.noticeCameBack = false;
				new MutationObserver(() => { window.noticeCameBack ||= place.childElementCount > 0; }).observe(place, { childList: true });
			});
		}
		await shot(owner, '3-owner-away');
		await shot(member, '3-member-away');
		// Longer than the first seconds after which a lost connection is loud.
		await owner.waitForTimeout(6_000);
		assert.match(await badge(owner).textContent(), /^Updating · back by \d/);
		assert.equal(await owner.locator('.offline-line').count(), 0);
	});
	ok('while it is away the badge says that it is the update');

	for (const page of [owner, member]) await gone(badge(page));
	await panel.getByRole('button', { name: 'Tell everyone' }).waitFor();
	for (const page of [owner, member]) assert.equal(await page.evaluate(() => window.noticeCameBack), false, 'the old notice comes back');
	ok('it is back, and nothing of it is left');

	await goingDown('0', '1');
	await notice(member).waitFor();
	await server.restart(async () => {
		await badge(member).getByText(/^Updating/).waitFor();
		await member.clock.fastForward(121_000);
		await member.locator('.badge--loud').getByText(/^Offline/).waitFor();
		await member.locator('.offline-line').waitFor({ state: 'attached' });
		await shot(member, '4-member-not-back');
	});
	ok('a server that is not back in time is offline like any other');
	assert.deepEqual(errors, []);
	console.log(`${passed.length} checks passed; pictures in ${shots}`);
} catch (error) {
	await shot(owner, 'failed-owner').catch(() => {});
	await shot(member, 'failed-member').catch(() => {});
	console.error(`failed after: ${passed.at(-1) ?? 'nothing'}; pictures in ${shots}`);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
