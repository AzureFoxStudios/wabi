// Real headful rendering of production delivery/persistence rows under desktop
// CSP. No server, account, socket, native command, or message mutation involved.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from './browser-check-setup.mjs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidence = await mkdtemp('/tmp/wabi-message-delivery-rows-');
const csp = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).app.security.csp;
const vite = await createServer({
	root, configFile: false, resolve: { alias: { $lib: root + 'src/lib' } },
	server: { host: '127.0.0.1', port: 0, open: false, fs: { allow: [root] } },
	plugins: [svelte({ configFile: false }), {
		name: 'message-delivery-rows', enforce: 'pre',
		resolveId(id) { if (id === '$app/environment') return '\0delivery-environment'; },
		load(id) { if (id === '\0delivery-environment') return 'export const browser=true; export const dev=true; export const building=false;'; },
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				if (req.url?.split('?')[0] !== '/__delivery_rows') return next();
				res.setHeader('Content-Type', 'text/html');
				res.setHeader('Content-Security-Policy', csp);
				res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Wabi delivery status fixture</title><div id="harness"></div><script type="module" src="/test/message-delivery-rows-browser-harness.ts"></script>');
			});
		}
	}]
});
let browser;
try {
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(90_000);
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/__delivery_rows`);
	await page.waitForFunction(() => window.__deliveryRows);
	const changing = page.locator('#changing-message');
	for (const theme of ['dark', 'light']) {
		await page.evaluate(theme => window.__deliveryRows.setTheme(theme), theme);
		for (const width of [1100, 390, 320]) {
			await page.setViewportSize({ width, height: 900 });
			await page.evaluate(() => window.__deliveryRows.setDelivery('queued'));
			await changing.getByRole('status').filter({ hasText: 'Queued — will send when online' }).waitFor();
			assert.equal(await changing.locator('.is-failed').count(), 0, 'waiting offline is not an error');
			await page.evaluate(() => window.__deliveryRows.setConnected(true));
			await changing.getByRole('status').filter({ hasText: 'Waiting — Wabi sends it as soon as it can' }).waitFor();
			await page.evaluate(() => window.__deliveryRows.setConnected(false));
			await page.evaluate(() => window.__deliveryRows.setDelivery('sending'));
			await changing.getByRole('status').filter({ hasText: 'Sending…' }).waitFor();
			assert.equal(await changing.getByRole('status').getAttribute('aria-live'), 'polite');
			assert.equal(await changing.getByRole('status').getAttribute('aria-atomic'), 'true');
			assert.equal(await page.locator('#confirmed-message [role="status"], #received-message [role="status"]').count(), 0);
			assert.equal(await page.getByRole('button', { name: /retry/i }).count(), 0, 'legacy Retry stub is not exposed');
			assert.match(await page.locator('#legacy-retrying').textContent(), /Earlier save status is unconfirmed/);
			assert.match(await page.locator('#legacy-failed').textContent(), /Check this conversation’s history before sending again/);
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
			await page.screenshot({ path: `${evidence}/${theme}-${width}.png`, fullPage: true });
			const exactError = `Not confirmed — <img src=x onerror="window.fixtureXss=true"> ${'long-diagnostic-'.repeat(18)}`;
			await page.evaluate(error => window.__deliveryRows.setDelivery('failed', error), exactError);
			await changing.getByRole('status').filter({ hasText: 'Not confirmed' }).waitFor();
			assert.equal((await changing.getByRole('status').textContent()).trim(), exactError, 'exact diagnostic remains safe text');
			assert.equal(await changing.locator('img').count(), 0);
			assert.equal(await page.evaluate(() => window.fixtureXss), undefined);
			assert.ok(await changing.getByRole('status').evaluate(node => node.scrollWidth <= node.clientWidth), 'long errors wrap inside narrow messages');
			assert.ok(await changing.getByRole('status').evaluate(node => node.getAnimations().length === 0), 'status changes add no animation');
			// It left, and nobody has answered: that is neither "sending" nor an error yet.
			await page.evaluate(() => window.__deliveryRows.setDelivery('sending', undefined, true, 'unknown'));
			await changing.getByRole('status').filter({ hasText: 'Wabi is checking whether it arrived.' }).waitFor();
			assert.equal(await changing.locator('.is-failed').count(), 0, 'finding out is not an error');
			// What its writer can do with one that was not sent stands beside it, and fits.
			await page.evaluate(() => window.__deliveryRows.setDelivery('failed', 'Not sent: You are muted here.', true, 'rejected', true));
			await changing.getByRole('status').filter({ hasText: 'You are muted here.' }).waitFor();
			for (const name of ['Try again', 'Edit', 'Copy', 'Remove']) {
				const button = changing.getByRole('button', { name, exact: true });
				assert.ok(await button.evaluate(node => { const box = node.getBoundingClientRect(), row = node.closest('.fixture-message').getBoundingClientRect(); return box.left >= row.left - 1 && box.right <= row.right + 1; }), `${name} stays inside its message`);
				await button.click();
			}
			assert.deepEqual(await page.evaluate(() => window.__deliveryRows.wasPressed()), ['again', 'edit', 'copy', 'remove']);
			await page.screenshot({ path: `${evidence}/${theme}-${width}-not-sent.png`, fullPage: true });
			await page.evaluate(() => window.__deliveryRows.setDelivery(undefined));
			await changing.getByRole('status').waitFor({ state: 'hidden' });
			await page.evaluate(() => window.__deliveryRows.setDelivery('failed', 'Private sender diagnostic', false, 'rejected', true));
			assert.equal(await changing.locator('[role="status"], button').count(), 0, 'received message must not show another sender’s local error');
		}
	}
	await page.evaluate(() => window.__deliveryRows.setDelivery('failed'));
	await changing.getByRole('status').filter({ hasText: 'Delivery not confirmed.' }).waitFor();
	// A button that goes away under the keyboard leaves the focus at its message, or at the one that stood next to it. A pointer has no place to lose.
	const focused = () => page.evaluate(() => document.activeElement?.id || 'nowhere');
	const notSent = () => page.evaluate(() => { document.activeElement?.blur(); window.__deliveryRows.setDelivery('failed', 'Not sent: You are muted here.', true, 'rejected', true, true); });
	const button = name => changing.getByRole('button', { name, exact: true });
	for (const keyboard of [true, false]) {
		await notSent();
		await (keyboard ? button('Try again').press('Enter') : button('Try again').click());
		await page.evaluate(() => window.__deliveryRows.setDelivery('sending'));
		await changing.getByRole('status').filter({ hasText: 'Sending…' }).waitFor();
		assert.equal(await focused(), keyboard ? 'changing-message' : 'nowhere', 'focus after Try again');
		await notSent();
		await (keyboard ? button('Remove').press('Enter') : button('Remove').click());
		await changing.waitFor({ state: 'detached' });
		assert.equal(await focused(), keyboard ? 'next-message' : 'nowhere', 'focus after Remove');
	}
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ status: 'passed', evidence, checks: ['live sending/failure/confirmation', 'own-message scope', 'safe exact errors', 'retained legacy warnings without Retry', 'dark/light at 1100/390/320px', 'long-error wrapping', 'polite status semantics', 'no status animation', 'focus after a button that goes away'] }));
} finally {
	await browser?.close();
	await vite.close();
}
