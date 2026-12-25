// A settings screen that could not read what is stored must not be able to save over it. The first read of each
// screen fails here; then nothing on it changes the server, and trying again brings what is stored.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { skipOwnerSetup } from './smoke-shell.mjs';

const app = await startApp(chromium);
const RULE = { id: 'fixture-rule', enabled: true, name: 'Fixture rule', pattern: 'spoiler', match: 'contains', caseSensitive: false, action: 'flag', timeoutMinutes: 10, reason: null };

try {
	const owner = await app.api.register('owner_fixture');
	const stored = async (path) => (await app.api(path, { token: owner.token, method: 'GET' })).body;
	const store = async (method, path, body) => assert.equal((await app.api(path, { token: owner.token, method, body })).status, 200, path);
	await store('PUT', '/server-center/safety', { enabled: true, rules: [RULE], defaultFlagChannelId: null });
	await store('PUT', '/server-center/rules', { text: 'Be kind to each other.', requireAckBeforePosting: false, materialChange: true });

	const page = await app.tab(await app.device(), owner);
	await skipOwnerSetup(page);
	const admin = page.locator('.admin-center-stage');
	const screens = [
		{ section: 'safety', path: '/server-center/safety', screen: admin.locator('.safety-center'), back: (screen) => screen.locator('article input.name'), shows: 'Fixture rule' },
		{ section: 'moderation', path: '/server-center/rules', screen: admin.locator('.rules-editor'), back: (screen) => screen.locator('textarea'), shows: 'Be kind to each other.' }
	];
	for (const { section, path, screen, back, shows } of screens) {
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
		await screen.getByText('The fixture is not ready.').waitFor();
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
	console.log('settings not loaded smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
