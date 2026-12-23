// Settings › Notifications says "on" only when this device really gets alerts: the browser holds a
// push subscription and the server still sends to it. The browser's push service is stood in for (no
// push is sent anywhere); the server is a real, empty one. WABI_SMOKE_SCREENSHOTS names a folder.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api } = app;
const steps = [];
const step = (name, run) => steps.push([name, run]);

/** What a browser hands out: an address nobody can reach, and keys of the right shape. */
function pushAddress(name) {
	const pair = createECDH('prime256v1');
	pair.generateKeys();
	return { endpoint: `https://push.invalid/${name}-${randomBytes(6).toString('hex')}`, keys: { p256dh: pair.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
}
async function device(sub, { installed = true, held = true, viewport } = {}) {
	const context = await app.device({ serviceWorkers: 'block', ...(viewport ? { viewport } : {}) });
	await context.addInitScript(({ sub, installed, held }) => {
		let current = null;
		const subscription = { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => { current = null; localStorage.setItem('fixture-push', 'gone'); return true; } };
		if ((localStorage.getItem('fixture-push') ?? (held ? 'held' : 'gone')) === 'held') current = subscription;
		const registration = { pushManager: { getSubscription: async () => current, subscribe: async () => { localStorage.setItem('fixture-push', 'held'); return (current = subscription); } }, addEventListener() {}, update: async () => {} };
		Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration), getRegistration: async () => registration, getRegistrations: async () => [registration], register: async () => registration, addEventListener() {}, removeEventListener() {}, controller: null } });
		window.PushManager = function PushManager() {};
		Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
		Notification.requestPermission = async () => 'granted';
		const real = window.matchMedia.bind(window);
		window.matchMedia = (query) => query === '(display-mode: standalone)' ? { ...real(query), matches: installed, addEventListener() {}, removeEventListener() {} } : real(query);
	}, { sub, installed, held });
	return context;
}
const posted = (context) => {
	const seen = [];
	context.on('request', (request) => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/push/') && request.method() !== 'GET') seen.push(`${request.method()} ${path.slice(10)}`); });
	return seen;
};
const background = (page) => page.getByRole('switch', { name: /^While .* is closed$/ });
const master = (page) => page.getByRole('switch', { name: 'Notifications', exact: true });
const note = (page) => page.locator('[data-note=push-server]');
const reads = (control, on) => control.and(control.page().locator(`[aria-checked=${on}]`)).waitFor();
async function reopen(page) {
	await page.keyboard.press('Escape');
	await page.getByRole('dialog', { name: 'Settings', exact: true }).waitFor({ state: 'detached' });
	await openSettings(page, 'Notifications');
}
const status = async (person, endpoint) => (await api('/push/device-status', { token: person.token, body: { endpoint } })).body;

try {
	const owner = await api.register('owner_fixture');
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	for (const name of ['member', 'phone', 'tab', 'shared', 'sharer', 'old']) await api.register(`${name}_fixture`);

	step('installed app: on, cut off, on again', async () => {
		const person = await api.signIn('member_fixture'), sub = pushAddress('member');
		const context = await device(sub);
		const page = await app.tab(context, person);
		await openSettings(page, 'Notifications');
		await reads(background(page), true);
		assert.equal(await note(page).count(), 0);
		assert.deepEqual(await status(person, sub.endpoint), { registered: true, eligible: true });
		// The server forgets the device while the browser still holds its subscription.
		assert.equal((await api('/push/subscribe', { token: person.token, method: 'DELETE', body: { endpoint: sub.endpoint } })).status, 200);
		const seen = posted(context);
		await reopen(page);
		await note(page).getByText('The server is not sending alerts to this device').waitFor();
		await reads(background(page), false);
		assert.ok(seen.length >= 1 && seen.every((request) => request === 'POST device-status'), `looking changed something: ${seen}`);
		assert.equal((await status(person, sub.endpoint)).registered, false);
		// With the keyboard alone.
		await background(page).focus();
		await page.keyboard.press('Space');
		await reads(background(page), true);
		assert.equal(await note(page).count(), 0);
		assert.equal((await status(person, sub.endpoint)).registered, true);
		// Off, and the server agrees.
		await background(page).click();
		await reads(background(page), false);
		assert.equal((await status(person, sub.endpoint)).registered, false);
		await context.close();
	});

	step('a browser tab: the note, and off and on again', async () => {
		const person = await api.signIn('tab_fixture'), sub = pushAddress('tab');
		const context = await device(sub, { installed: false });
		const page = await app.tab(context, person);
		await openSettings(page, 'Notifications');
		await page.getByText('Direct messages', { exact: true }).first().waitFor();
		assert.equal(await background(page).count(), 0);
		await api('/push/subscribe', { token: person.token, method: 'DELETE', body: { endpoint: sub.endpoint } });
		await reopen(page);
		await note(page).getByText('Turn Notifications off and on again').waitFor();
		for (const [width, height] of [[1280, 900], [390, 844], [320, 740]]) {
			await page.setViewportSize({ width, height });
			for (const language of await app.languages(page)) {
				await app.setLanguage(page, language);
				await page.waitForTimeout(150);
				const box = await note(page).evaluate((node) => ({ over: node.scrollWidth - node.clientWidth, text: node.textContent }));
				assert.ok(box.over <= 1 && !/notif\./.test(box.text), `${width}px ${language}: ${JSON.stringify(box)}`);
				await note(page).scrollIntoViewIfNeeded();
				await app.picture(page, `push-note-${width}-${language}`);
			}
		}
		await app.setLanguage(page, 'en');
		await page.setViewportSize({ width: 1280, height: 900 });
		await master(page).click();
		await reads(master(page), false);
		assert.equal(await note(page).count(), 0, 'no advice to switch on what was just switched off');
		await master(page).click();
		await reads(master(page), true);
		await page.waitForFunction(() => !document.querySelector('[data-note=push-server]'));
		assert.equal((await status(person, sub.endpoint)).registered, true);
		await context.close();
	});

	step('cut off by "sign out everywhere else"', async () => {
		const phone = await api.signIn('phone_fixture'), sub = pushAddress('phone');
		assert.equal((await api('/push/subscribe', { token: phone.token, body: { ...sub, deviceId: 'fixture-phone' } })).status, 200);
		const laptop = await api.signIn('phone_fixture');
		assert.equal((await api('/auth/change-password', { token: laptop.token, body: { currentPassword: app.password, newPassword: `${app.password}2` } })).status, 200);
		assert.equal((await status(laptop, sub.endpoint)).registered, false, 'the cut-off device still counts as listed');
		// The person switched background alerts off here before, so signing in registers nothing.
		const context = await device(sub);
		await context.addInitScript(() => localStorage.setItem('wabi.pushOptOut', 'true'));
		const page = await app.tab(context, await api.signIn('phone_fixture', `${app.password}2`));
		await openSettings(page, 'Notifications');
		await note(page).waitFor();
		await reads(background(page), false);
		await context.close();
	});

	step('one browser, two people', async () => {
		const a = await api.signIn('shared_fixture'), b = await api.signIn('sharer_fixture'), sub = pushAddress('shared');
		assert.equal((await api('/push/subscribe', { token: a.token, body: { ...sub, deviceId: 'fixture-shared' } })).status, 200);
		const context = await device(sub);
		await context.addInitScript(() => localStorage.setItem('wabi.pushOptOut', 'true'));
		const page = await app.tab(context, b);
		await openSettings(page, 'Notifications');
		await reads(background(page), false);
		await master(page).click();
		await reads(master(page), false);
		assert.equal((await status(a, sub.endpoint)).registered, true, 'B looking at Settings, or switching off, ended A’s alerts');
		assert.equal(await page.evaluate(() => localStorage.getItem('fixture-push')), null, 'A’s subscription was dropped from the browser');
		await context.close();
	});

	step('an older server, no answer, a refusal, a guest', async () => {
		const person = await api.signIn('old_fixture'), sub = pushAddress('old');
		const context = await device(sub);
		let answer = { status: 404, json: { error: 'not_found' } };
		await context.route('**/api/push/device-status', (route) => answer ? route.fulfill(answer) : route.abort());
		const page = await app.tab(context, person);
		await openSettings(page, 'Notifications');
		await reads(background(page), true);
		assert.equal(await note(page).count(), 0, 'an older server keeps the old meaning');
		for (const next of [null, { status: 403, json: { error: 'Account banned' } }, { status: 500, json: {} }]) {
			answer = next;
			await reopen(page);
			await note(page).getByText('could not be asked').waitFor();
			await reads(background(page), false);
		}
		assert.equal(await background(page).isDisabled(), true, 'nobody knows what a click would mean now');
		answer = { status: 200, json: { registered: true, eligible: true } };
		await note(page).getByRole('button', { name: 'Check again' }).click();
		await reads(background(page), true);
		// Switched off while the server cannot be told: no promise that nothing arrives.
		await context.route('**/api/push/subscribe', (route) => route.abort());
		answer = null;
		await background(page).click();
		await page.getByText('The server could not be told').waitFor();
		assert.equal(await page.getByText('Nothing arrives on this device').count(), 0);
		await context.unroute('**/api/push/subscribe');
		answer = { status: 200, json: { registered: false, eligible: false } };
		await reopen(page);
		await page.waitForTimeout(700);
		assert.equal(await note(page).count(), 0, 'a guest has nothing to switch on');
		await reads(background(page), false);
		await context.close();
	});

	await Promise.all([0, 1, 2].map(async () => {
		for (let next = steps.shift(); next; next = steps.shift()) {
			await next[1]();
			console.log(`- ${next[0]}`);
		}
	}));
	console.log('notification switch browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
