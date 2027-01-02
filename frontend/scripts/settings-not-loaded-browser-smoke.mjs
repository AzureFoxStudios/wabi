// A settings screen that could not read what is stored must not be able to save over it. The first read of each
// screen fails here; then nothing on it changes the server, and trying again brings what is stored.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

const app = await startApp(chromium);
const RULE = { id: 'fixture-rule', enabled: true, name: 'Fixture rule', pattern: 'spoiler', match: 'contains', caseSensitive: false, action: 'flag', timeoutMinutes: 10, reason: null };

try {
	const owner = await app.api.register('owner_fixture');
	const stored = async (path) => (await app.api(path, { token: owner.token, method: 'GET' })).body;
	const store = async (method, path, body) => assert.equal((await app.api(path, { token: owner.token, method, body })).status, 200, path);
	await store('PUT', '/server-center/safety', { enabled: true, rules: [RULE], defaultFlagChannelId: null });
	await store('PUT', '/server-center/rules', { text: 'Be kind to each other.', requireAckBeforePosting: false, materialChange: true });

	const page = await app.tab(await app.device(), owner);
	const admin = page.locator('.admin-center-stage');
	const screens = [
		{ section: 'safety', path: '/server-center/safety', screen: admin.locator('.safety-center'), back: (screen) => screen.locator('article input.name'), shows: 'Fixture rule', says: 'The fixture is not ready.' },
		{ section: 'moderation', path: '/server-center/rules', screen: admin.locator('.rules-editor'), back: (screen) => screen.locator('textarea'), shows: 'Be kind to each other.', says: 'The rules didn’t load.' }
	];
	for (const { section, path, screen, back, shows, says } of screens) {
		const before = await stored(path);
		const writes = [];
		let reads = 0;
		await page.route(`**/api${path}`, (route) => {
			const method = route.request().method();
			if (method === 'PUT') writes.push(route.request().postData());
			if (method === 'GET' && ++reads === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"The fixture is not ready."}' });
			return route.continue();
		});
		await page.evaluate(async (section) => (await import('/src/lib/adminNavigationState.ts')).openAdminSection(section), section);
		await screen.waitFor();
		await screen.evaluate((element) => { if (element instanceof HTMLDetailsElement) element.open = true; });
		await screen.getByText(says).waitFor();
		await app.picture(screen, `not-loaded-${section}`);

		// What can still be pressed; the choice about admins is stored and read on its own.
		const controls = screen.locator('button:enabled, input:enabled, textarea:enabled').and(page.locator(':not(.admins-mode *)'));
		assert.deepEqual(await controls.evaluateAll((elements) => elements.map((element) => element.textContent.trim() || element.type)), ['Retry'], `${section}: only trying again is left`);
		await screen.getByRole('button', { name: 'Retry', exact: true }).click();
		await back(screen).waitFor();
		assert.equal(await back(screen).inputValue(), shows, section);
		await app.picture(screen, `loaded-again-${section}`);
		assert.deepEqual(writes, [], `${section}: nothing was sent`);
		assert.deepEqual(await stored(path), before, `${section}: the server kept what it had`);
		console.log(`- ${section}`);
	}

	// A text somebody wrote by hand stays one until they want a list, and nothing of it goes missing without a word.
	await store('PUT', '/server-center/rules', { text: 'Hello there.\n\n1) No shouting: not even in capitals\n2) No spoilers', requireAckBeforePosting: false, materialChange: false });
	await page.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('safety'));
	await page.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('moderation'));
	const house = admin.locator('.rules-editor');
	await house.evaluate((element) => { element.open = true; });
	await house.getByRole('button', { name: 'Make a list of it' }).click();
	await house.getByText('This line didn’t look like a rule:').waitFor();
	await app.picture(house, 'rules-as-a-list');
	assert.equal(await house.getByRole('button', { name: 'Save rules' }).isEnabled(), false, 'a line nobody decided about is not lost');
	await house.getByText('Some lines aren’t sorted yet').waitFor();
	await house.getByRole('button', { name: 'Leave it out' }).click();
	assert.deepEqual(await house.locator('input.name').evaluateAll((all) => all.map((one) => one.value)), ['No shouting', 'No spoilers']);
	await house.getByText('Ask everybody again').waitFor();
	await house.getByRole('button', { name: 'Save rules' }).click();
	await house.locator('.sc-note').waitFor();
	assert.equal((await stored('/server-center/rules')).rules.text, '1. **No shouting**  \n   not even in capitals\n2. No spoilers');

	// With the rules on screen, saving works as before.
	await page.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('safety'));
	const safety = admin.locator('.safety-center');
	await safety.locator('article').waitFor();
	await safety.locator('.master input').uncheck();
	await safety.getByRole('button', { name: 'Save safety rules', exact: true }).click();
	await safety.locator('.sc-note[role="status"]').waitFor();
	const { policy } = await stored('/server-center/safety');
	assert.equal(policy.enabled, false);
	assert.equal(policy.rules[0].name, 'Fixture rule');

	// Alerts while the app is closed: turning off calls leaves the choices about private messages and meetings alone.
	await store('POST', '/server-center/rules/ack', { revision: (await stored('/server-center/rules')).rules.revision });
	await store('PUT', '/push/preferences', { directMessages: false, calls: true });
	const phone = await app.device();
	await phone.addInitScript(() => {
		Object.defineProperty(window.Notification, 'permission', { get: () => 'granted' });
		Object.defineProperty(navigator, 'serviceWorker', { value: Object.assign(new EventTarget(), {
			controller: null, register: () => new Promise(() => {}), getRegistration: async () => undefined, getRegistrations: async () => [],
			ready: Promise.resolve({ pushManager: { getSubscription: async () => ({ endpoint: 'https://push.example.test/fixture' }) } })
		}) });
	});
	await phone.route('**/api/push/device-status', (route) => route.fulfill({ json: { registered: true, eligible: true } }));
	await phone.route('**/api/push/preferences', (route) => route.request().method() === 'GET' ? route.fulfill({ status: 503, json: {} }) : route.continue());
	await phone.route('**/api/server-center/role-holders', (route) => route.fulfill({ status: 503, json: {} }));
	const alerts = await app.tab(phone, owner);
	const settings = await openSettings(alerts, 'Notifications');
	await settings.getByRole('switch', { name: 'Incoming calls', exact: true }).click();
	await settings.locator('[role="switch"][aria-labelledby="notif-push-calls-label"][aria-checked="false"]:enabled').waitFor();
	assert.deepEqual(await stored('/push/preferences'), { directMessages: false, calls: false, meetings: true });
	console.log('- alerts while the app is closed');

	// Role reactions on a message: with the roles unread the empty list says nothing, so it cannot be saved.
	await alerts.keyboard.press('Escape');
	await settings.waitFor({ state: 'detached' });
	await alerts.locator('[data-drop-anchor="channel"]', { hasText: 'general' }).first().click();
	await alerts.locator('textarea, [contenteditable="true"]').first().click();
	await alerts.keyboard.type('Pick a role');
	await alerts.keyboard.press('Enter');
	// A message the server doesn't have yet has no menu, so this waits for the one it has taken.
	const message = alerts.locator('[data-message-id]:not([data-message-id^="optimistic:"])', { hasText: 'Pick a role' }).first();
	await message.waitFor();
	await message.click({ button: 'right' });
	await alerts.getByText('Role reactions…', { exact: true }).click();
	const dialog = alerts.getByRole('dialog').filter({ hasText: 'Role reactions' });
	await dialog.waitFor();
	assert.equal(await dialog.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true, 'role reactions');
	console.log('- role reactions');
	console.log('settings not loaded smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
