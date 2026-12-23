// The notes above a request in the Assistant of a Project. A member's own AI cannot take one, and the
// page says so before anything is written. A paused AI that could take one says that it waits; only a
// server that does not mark such an AI leads there, so that answer is changed on its way. Real app, an
// empty server of its own, no AI called. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api } = app;
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}
try {
	const owner = await api.register('garden_owner'), hana = await api.register('hana_fixture');
	const project = (await done(api('/channels', { token: owner.token, body: { name: 'Garden club', channel_type: 'planning' } }), 'project')).id;
	await done(api(`/channels/${project}/join`, { token: hana.token, body: {} }), 'join');
	for (const person of [owner, hana]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const { requestId } = await done(api('/bot/member-ai/request', { token: hana.token, body: { username: 'wren_fixture', note: 'Seed list' } }), 'ask');
	const approve = { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { requestId } };
	const bot = (await done(api('/bot/member-ai/approve', approve), 'approve')).botUserId;
	await done(api('/bot/member-ai/channel-access', { token: hana.token, body: { botUserId: bot, channelId: project, allow: true } }), 'into the Project');
	const pause = async (paused) => done(api('/bot/member-ai/pause', { token: hana.token, headers: paused ? {} : { 'X-Stepup-Token': await api.stepup(hana.token) }, body: { botUserId: bot, paused } }), 'pause');
	await pause(true);
	const ask = { operationId: randomUUID(), botUserId: bot, mode: 'chat', prompt: 'When do beans go out?', providerConsent: true };
	assert.equal((await api(`/projects/${project}/runs`, { token: hana.token, body: ask })).status, 409, 'what the note is about');

	const page = await app.tab(await app.device(), hana);
	const tab = page.locator('.project-tabs').getByRole('button', { name: 'Assistant' });
	for (let tries = 0; tries < 6 && !(await tab.isVisible()); tries++) {
		await page.getByText('Garden club', { exact: true }).first().click();
		await tab.waitFor({ timeout: 5000 }).catch(() => {});
	}
	await tab.click();
	const form = page.locator('.assistant form'), note = form.locator('.w-notice');
	/** One short bold line, what follows in ordinary type, room around it, in every language and width. */
	const everywhere = async (name) => {
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 900 });
			await page.waitForTimeout(300);
			for (const language of await app.languages(page)) {
				await app.setLanguage(page, language);
				await page.waitForTimeout(150);
				await note.scrollIntoViewIfNeeded();
				const seen = await note.evaluate((box) => ({
					out: document.documentElement.scrollWidth > innerWidth || box.getBoundingClientRect().right > innerWidth,
					// The name of the thing in one short bold line, what follows from it in ordinary type.
					title: box.querySelector('.w-notice__title').innerText, text: box.querySelector('.w-notice__text')?.innerText ?? '',
					gaps: [box.previousElementSibling, box.nextElementSibling].map((other) => other && Math.abs(other.getBoundingClientRect().top > box.getBoundingClientRect().top ? other.getBoundingClientRect().top - box.getBoundingClientRect().bottom : box.getBoundingClientRect().top - other.getBoundingClientRect().bottom))
				}));
				await app.picture(form, `${name}-${width}-${language}`);
				assert.equal(seen.out, false, `${language} at ${width}`);
				assert.ok(seen.title.length < 60 && seen.text.length > 40, `${language}: ${JSON.stringify(seen)}`);
				assert.ok(seen.gaps.every((gap) => gap === null || gap >= 8), `${language} at ${width}: ${JSON.stringify(seen)}`);
			}
			await app.setLanguage(page, 'en');
		}
	};
	const send = form.getByRole('button', { name: 'Send request' });
	await note.getByText('wren_fixture cannot take requests here.', { exact: true }).waitFor({ timeout: 60_000 });
	await form.getByLabel('Your request').fill('When do beans go out?');
	await form.getByRole('checkbox', { name: /Send this request/ }).check();
	assert.equal(await send.isDisabled(), true);
	await everywhere('no-program');

	await page.route('**/api/projects/*/members', async (route) => {
		const response = await route.fetch(), data = await response.json();
		await route.fulfill({ response, json: { members: data.members.map(({ noProgram, ...member }) => member) } });
	});
	await note.getByText('wren_fixture is paused right now.', { exact: true }).waitFor();
	assert.equal(await send.isDisabled(), false);
	await everywhere('paused-ai');
	await pause(false);
	await note.waitFor({ state: 'detached' });

	// A new card says why somebody is missing from the list of people it can be given to.
	await page.locator('.project-tabs').getByRole('button').first().click();
	await page.getByRole('button', { name: 'New card' }).first().click();
	const dialog = page.getByRole('dialog');
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const hint = dialog.getByText('Listed are the people who have opened this Project.');
		await hint.scrollIntoViewIfNeeded();
		await page.waitForTimeout(300);
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
		await app.picture(page, `card-assignee-${width}`);
	}
	console.log('paused AI note browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
