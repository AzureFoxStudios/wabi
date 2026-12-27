// The app opens in browsers that leave something out: an ordinary iPhone tab and many in-app browsers have no
// notifications, a browser told to block all cookies refuses to store anything, and on plain http, which is how a
// server in a home network is opened, some parts are missing. Each is opened as a visitor (the sign-in form appears)
// and as somebody signed in (the app opens).
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

// Browsers trust 127.0.0.1 like https, so plain http needs another address: it leads to this machine too.
const HOME_NETWORK = '100.64.0.1';
const app = await startApp(chromium, {}, ['--no-proxy-server', `--host-resolver-rules=MAP ${HOME_NETWORK} 127.0.0.1`]);
const nothing = () => {};
/**
 * `without` runs in the page before anything of the app does; `leftOut` is what must be so then.
 * `member` is what somebody signed in does there; without it only the visitor is looked at.
 */
const browsers = [
	{
		name: 'no notifications, as in an iPhone tab',
		without: () => { delete window.Notification; delete window.PushManager; delete window.requestIdleCallback; delete Navigator.prototype.serviceWorker; },
		leftOut: () => !('Notification' in window) && !('serviceWorker' in navigator),
		member: (context, person) => app.tab(context, person)
	},
	{
		name: 'the start fails half way: the sign-in form comes all the same',
		without: () => { Object.defineProperty(window.Notification, 'permission', { get() { throw new Error('fixture'); } }); },
		leftOut: () => { try { return !Notification.permission; } catch { return true; } }
	},
	{
		name: 'plain http in a home network',
		at: app.address.replace('127.0.0.1', HOME_NETWORK),
		without: nothing,
		leftOut: () => !isSecureContext,
		async member(context, person) {
			const page = await app.tab(context, person, { at: this.at });
			// The Planner could not be opened there, for want of crypto.randomUUID.
			await openWorkspace(page, WORKSPACES.planner);
			await page.locator('.planner-surface').waitFor();
			assert.match(await page.evaluate(() => crypto.randomUUID()), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		}
	},
	{
		name: 'all cookies blocked: a visit without anything stored',
		without: () => {
			for (const name of ['localStorage', 'sessionStorage', 'indexedDB', 'caches']) {
				Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } });
			}
		},
		leftOut: () => { try { return !indexedDB; } catch { return true; } },
		says: /Access is denied/, // the offline copies are not kept
		async member(_context, person, visitor) {
			await visitor.locator('input[autocomplete="username"]').fill(person.name);
			await visitor.locator('input[autocomplete="current-password"]').fill(app.password);
			await visitor.keyboard.press('Enter');
			await waitForAppShell(visitor);
		}
	}
];

try {
	const member = await app.api.register('member_fixture');
	for (const browser of browsers) {
		const { name, without, leftOut, says, at = app.address } = browser;
		const context = await app.device();
		await context.addInitScript(without);
		const failures = [];
		context.on('weberror', (failure) => failures.push(String(failure.error())));

		const visitor = await context.newPage();
		await visitor.goto(at);
		assert.equal(await visitor.evaluate(leftOut), true, `fixture: ${name}`);
		await visitor.locator('.login-container input[autocomplete="username"]').waitFor({ timeout: 60_000 });
		await visitor.locator('#wabi-boot-shell').waitFor({ state: 'hidden' });
		await browser.member?.(context, member, visitor);
		assert.deepEqual(failures.filter((failure) => !failure.includes('ResizeObserver loop') && !says?.test(failure)), [], name);
		await context.close();
		console.log(`- ${name}`);
	}
	console.log('missing browser parts smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
