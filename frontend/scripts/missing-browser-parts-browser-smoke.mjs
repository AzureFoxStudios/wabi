// The app opens in browsers that leave something out. An ordinary iPhone tab and many in-app browsers have no
// notifications. Each is opened as a visitor (the sign-in form appears) and as somebody signed in (the app opens).
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
/** `without` runs in the page before anything of the app does; `leftOut` is what must be gone then. */
const browsers = [
	{
		name: 'no notifications, as in an iPhone tab',
		without: () => { delete window.Notification; delete window.PushManager; delete window.requestIdleCallback; delete Navigator.prototype.serviceWorker; },
		leftOut: () => !('Notification' in window) && !('serviceWorker' in navigator)
	},
	{
		name: 'the start fails half way: the sign-in form comes all the same',
		visitorOnly: true,
		without: () => { Object.defineProperty(window.Notification, 'permission', { get() { throw new Error('fixture'); } }); },
		leftOut: () => { try { return !Notification.permission; } catch { return true; } }
	}
];

try {
	const member = await app.api.register('member_fixture');
	for (const { name, without, leftOut, visitorOnly } of browsers) {
		const context = await app.device();
		await context.addInitScript(without);
		const failures = [];
		context.on('weberror', (failure) => failures.push(String(failure.error())));

		const visitor = await context.newPage();
		await visitor.goto(app.address);
		assert.equal(await visitor.evaluate(leftOut), true, `fixture: ${name}`);
		await visitor.locator('.login-container input[autocomplete="username"]').waitFor({ timeout: 60_000 });
		await visitor.locator('#wabi-boot-shell').waitFor({ state: 'hidden' });

		if (!visitorOnly) {
			const page = await app.tab(context, member);
			await page.locator('.main-content .chat-surface').waitFor();
		}
		assert.deepEqual(failures.filter((failure) => !failure.includes('ResizeObserver loop')), [], name);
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
