// Somebody new signs in to a community with voice rooms they never opened: the app asks the server
// for nothing it refuses. After joining one, that room's rules are there. A guest in a forum sees the
// score of a post and no vote buttons. Real app, an empty server of its own.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api, server } = app;
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}
try {
	const owner = await api.register('garden_owner'), hana = await api.register('hana_fixture');
	await done(api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } }), 'guests may come');
	const room = async (name, channel_type) => (await done(api('/channels', { token: owner.token, body: { name, channel_type } }), name)).id;
	const voice = [await room('Porch', 'voice'), await room('Shed', 'voice'), await room('Attic', 'voice')];
	await done(api(`/channels/${voice[0]}/join`, { token: owner.token, body: {} }), 'the owner opens it');
	await done(api(`/voice-policy/${voice[0]}`, { token: owner.token, method: 'PUT', body: { voiceSettings: { userLimit: 7 } } }), 'a rule');
	const forum = await room('Recipes', 'forum');
	await done(api(`/channels/${forum}/join`, { token: owner.token, body: {} }), 'the owner opens the forum');
	await done(api(`/forum/${forum}/threads`, { token: owner.token, body: { title: 'Bean soup', body: 'Soak overnight', tags: [] } }), 'a thread');
	for (const person of [owner, hana]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');

	// ── Somebody new ────────────────────────────────────────────────────────
	const asked = [];
	const context = await app.device({ permissions: ['microphone'] });
	context.on('response', (response) => { if (response.url().startsWith(`${server.origin}/api/`)) asked.push(`${response.status()} ${new URL(response.url()).pathname}`); });
	const page = await app.tab(context, hana);
	const porch = page.getByText('Porch', { exact: true }).first();
	await porch.waitFor({ timeout: 60_000 });
	await page.waitForTimeout(3000);
	assert.deepEqual(asked.filter((line) => /^4(01|03)/.test(line)), [], 'refused at sign-in');
	assert.deepEqual(asked.filter((line) => line.includes('/voice-policy/')), [], 'no room of these is joined yet');
	await porch.click();
	for (let n = 0; n < 100 && !asked.some((line) => line === `200 /api/voice-policy/${voice[0]}`); n++) await page.waitForTimeout(200);
	assert.deepEqual(asked.filter((line) => line.includes('/voice-policy/')), [`200 /api/voice-policy/${voice[0]}`], 'asked once, after joining');
	await page.getByText(/^\s*\d\s*\/\s*7\s*$/).first().waitFor({ state: 'attached' });
	console.log('ok  the app asks for a voice room’s rules once it is joined, and for nothing that is refused');

	const staff = [];
	const desk = await app.device();
	desk.on('response', (response) => { if (response.url().startsWith(`${server.origin}/api/`)) staff.push(`${response.status()} ${new URL(response.url()).pathname}`); });
	await app.tab(desk, owner);
	for (let n = 0; n < 100 && !staff.includes('200 /api/server-center/bans'); n++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(staff.filter((line) => line.endsWith('/server-center/bans')).join(), '200 /api/server-center/bans', 'staff still get the list of bans, once');

	// ── A guest in the forum ────────────────────────────────────────────────
	const visitor = await done(api('/auth/guest', { body: { username: 'visitor_fixture' } }), 'guest');
	const guest = { id: visitor.user.id, name: visitor.user.username, token: visitor.accessToken, refresh: visitor.refreshToken ?? '', origin: server.origin };
	for (const [person, options, buttons] of [[guest, { guest: true }, 0], [hana, {}, 2]]) {
		const tab = await app.tab(await app.device(), person, options);
		await tab.getByText('Recipes', { exact: true }).first().click();
		await tab.getByText('Bean soup').first().click();
		await tab.locator('.forum-vote:visible, .forum-score:visible').first().waitFor();
		assert.equal(await tab.locator('.forum-vote-btn').count(), buttons, person.name);
		if (!buttons) await tab.locator('.forum-score').first().waitFor();
		await app.picture(tab, `forum-${person.name}`);
	}
	console.log('ok  a guest reads the score and is offered no vote; a member is');
	console.log('first sign-in browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
