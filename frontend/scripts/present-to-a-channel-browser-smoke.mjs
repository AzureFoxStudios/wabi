// A presentation in front of a channel: a resting laser pointer doesn't end it, whoever started it can take it back
// from somebody who left, and where only staff may write the room says so instead of refusing a question.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '200' });
/** The same screen in every language, on a desk and as narrow as a phone. */
async function everywhere(page, name, look) {
	for (const language of ['en', 'es', 'th']) {
		for (let tries = 0; tries < 3 && await page.evaluate(() => document.documentElement.lang) !== language; tries++) await app.setLanguage(page, language);
		await look(language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await app.resize(page, viewport);
			await page.waitForTimeout(800); // the panel at the side slides back after a phone's width
			await app.picture(page, `${name}-${language}${size}`);
			// What sticks out of its place is cut off without a scroll bar, so that counts too.
			const over = await page.evaluate((desk) => {
				let most = document.documentElement.scrollWidth - innerWidth;
				for (let box = document.querySelector('.room'); desk && box; box = box.parentElement) most = Math.max(most, box.scrollWidth - box.clientWidth);
				return most;
			}, !size);
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
		}
		await page.setViewportSize({ width: 1280, height: 900 });
	}
	await app.setLanguage(page, 'en');
}
const words = Object.fromEntries(await Promise.all(['en', 'es', 'th'].map(async (language) => [language, JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'))])));
const heading = (page, name) => page.getByRole('heading', { name, exact: true }).first().waitFor({ timeout: 30_000 });
const watch = (page, id) => page.evaluate(async (id) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace('audience', { sessionId: id }); }, id);
const press = (page, name) => page.getByRole('button', { name, exact: true }).first().click();

const errors = [];
try {
	const owner = await app.api.register('owner'), ben = await app.api.register('ben');
	await app.api('/server-center/reception/complete', { token: ben.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const rooms = {};
	for (const [name, channel_type] of [['garden', 'text'], ['news', 'announcement']]) {
		const { status, body } = await app.api('/channels', { token: owner.token, body: { name, channel_type } });
		assert.equal(status, 200); rooms[name] = body.id;
	}
	const join = async (name) => assert.equal((await app.api(`/channels/${rooms[name]}/join`, { token: ben.token, body: {} })).status, 200);
	const tab = async (person) => { const page = await app.tab(await app.device(), person); page.on('pageerror', (error) => errors.push(error.message)); page.on('console', (line) => { if (line.text().includes('[i18n]')) console.log(line.text()); }); await page.evaluate(async () => { await (await import('/src/lib/workspaces/addonState.ts')).setWorkspaceAddonEnabled('present', true); }); return page; };
	const o = await tab(owner), b = await tab(ben);
	const deck = await o.evaluate(async () => {
		const [{ captureScope }, { createArtifact }, { initialize, addSlide }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts'), import('/src/lib/workspaces/present/model.ts')]);
		const file = await createArtifact(await captureScope(), 'present', 'Garden plan', (doc) => { const data = doc.getMap('data'); initialize(data, 'Garden plan'); addSlide(data, { title: 'Beds', body: 'Tomatoes by the wall' }); addSlide(data, { title: 'Water', body: 'Every evening' }); });
		const { id } = file; await file.close(); return id;
	});
	const start = async (channel, look) => {
		await o.evaluate(async (id) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace('present', { id }); }, deck);
		await press(o, 'Ways to present');
		await o.getByRole('menuitem', { name: /^Present to a channel…/ }).click();
		const dialog = o.getByRole('dialog');
		await dialog.waitFor();
		const value = await dialog.locator('option').filter({ hasText: channel }).first().getAttribute('value');
		await dialog.locator('select').selectOption(value);
		await look?.();
		const made = o.waitForResponse((response) => response.url().endsWith('/api/workspace/presentations') && response.request().method() === 'POST');
		await dialog.getByRole('button', { name: 'Start presentation', exact: true }).click();
		const response = await made; assert.equal(response.status(), 200, await response.text());
		await heading(o, 'Garden plan');
		return (await response.json()).id;
	};

	// ---- In front of a channel ----
	const room = await start('garden', () => everywhere(o, 'start', (language) => o.getByRole('dialog').getByRole('button', { name: words[language].office.present.start, exact: true }).waitFor()));
	await watch(b, room);
	await b.getByText(words.en.audience_ws.no_access, { exact: true }).waitFor();
	await join('garden');
	await press(b, 'Try again'); await heading(b, 'Garden plan');
	console.log('- the visible slides reach somebody in the channel');

	// ---- The laser rests while the slides go on ----
	await press(o, 'Laser pointer');
	const box = await o.locator('.room-frame').boundingBox();
	await o.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await b.locator('.laser-dot').waitFor({ timeout: 10_000 });
	await app.picture(b, 'laser');
	await o.keyboard.press('ArrowRight');
	await heading(b, 'Beds');
	const until = Date.now() + 20_000;
	while (Date.now() < until) { assert.equal(await b.getByText(words.en.audience_ws.lost, { exact: true }).count(), 0, 'the presenter counts as gone'); await b.waitForTimeout(500); }
	await o.keyboard.press('ArrowRight'); await heading(b, 'Water');
	console.log('- the pointer rests for twenty seconds, and the presenter still has the slides');

	// ---- A question ----
	if (!await b.getByLabel(words.en.audience_ws.question, { exact: true }).isVisible()) await b.getByRole('button', { name: /^Questions/ }).first().click();
	for (const text of ['How much water?', 'And the roses?']) {
		await b.getByLabel(words.en.audience_ws.question, { exact: true }).fill(text);
		await press(b, 'Post question');
		await b.locator('.room-question__body').getByText(text, { exact: true }).waitFor();
		assert.equal(await b.getByLabel(words.en.audience_ws.question, { exact: true }).inputValue(), '');
	}
	await everywhere(b, 'watching', (language) => b.getByText(words[language].audience_ws.post, { exact: true }).first().waitFor());
	console.log('- two questions one after the other');
	await everywhere(b, 'arrived', async (language) => {
		const box = b.getByLabel(words[language].audience_ws.question, { exact: true }), post = b.getByRole('button', { name: words[language].audience_ws.post, exact: true }).first();
		await b.route(/\/presentations\/[^/]+\/questions(\?|$)/, async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
		await box.fill(`Who has a sawe? ${language}`); await post.click();
		await b.getByText(words[language].audience_ws.question_unsure).first().waitFor();
		await box.fill(`Who has a saw? ${language}`); await post.click();
		await b.getByText(words[language].audience_ws.earlier_arrived).first().waitFor();
		assert.equal(await box.inputValue(), `Who has a saw? ${language}`, 'the corrected question is still there');
	});
	await b.getByLabel(words.en.audience_ws.question, { exact: true }).fill('');
	console.log('- a question whose answer got lost arrives once, and the corrected one is kept');

	// ---- Whoever has the slides leaves ----
	await press(o, 'More options');
	await o.getByRole('menuitem', { name: /^Pass control…/ }).click();
	await everywhere(o, 'pass', (language) => o.getByLabel(words[language].audience_ws.new_presenter, { exact: true }).waitFor());
	await o.getByLabel('New presenter', { exact: true }).selectOption(String(ben.id));
	await o.getByRole('dialog').getByRole('button', { name: 'Pass control', exact: true }).click();
	await b.getByRole('button', { name: 'End presentation', exact: true }).waitFor();
	await everywhere(b, 'presenter', (language) => b.getByText(words[language].audience_ws.no_notes, { exact: true }).waitFor());
	// Somebody takes away the right to write here in the middle of it.
	const silent = async (route) => { const response = await route.fetch(), body = await response.json(); await route.fulfill({ response, json: body && 'mayAsk' in body ? { ...body, mayAsk: false } : body }); };
	const itsAddress = new RegExp(`/api/workspace/presentations/${room}`);
	await b.route(itsAddress, silent);
	await everywhere(b, 'cannot-write', (language) => b.getByText(words[language].audience_ws.cannot_write, { exact: true }).waitFor({ timeout: 30_000 }));
	await b.unroute(itsAddress, silent);
	// The server does it, but the answer gets lost. Nobody may read that the others don't see it.
	const answers = new RegExp(`/api/workspace/presentations/${room}\\?edition`);
	await b.route(answers, async (route) => { if (route.request().method() === 'POST') await route.fetch(); await route.abort(); });
	await press(b, 'Previous slide');
	await heading(o, 'Beds');
	await b.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor(); await app.picture(b, 'was-away-no-answer');
	await b.unroute(answers);
	await heading(b, 'Beds');
	await b.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor({ state: 'detached' });
	// The same, while the page is just asking how things stand. What was asked before the click says nothing about it.
	{
		let asking, go; const asked = new Promise((done) => { asking = done; }), held = new Promise((done) => { go = done; });
		let reads = 0;
		await b.route(answers, async (route) => {
			if (route.request().method() === 'POST') { await route.fetch(); await route.abort(); return; }
			if (reads++) { await held; await route.continue().catch(() => {}); return; }
			const before = await route.fetch(); asking();
			await b.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor();
			await route.fulfill({ response: before });
		});
		await asked; await press(b, 'Previous slide'); await heading(o, 'Garden plan');
		await b.waitForTimeout(800);
		assert(await b.getByText(words.en.audience_ws.no_answer, { exact: true }).isVisible(), 'the old answer takes nothing away');
		go(); await b.unroute(answers);
		await heading(b, 'Garden plan'); await b.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor({ state: 'detached' });
		await press(b, 'Next slide'); await heading(o, 'Beds');
	}
	await heading(b, 'Beds');
	await b.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor({ state: 'detached' });
	assert.equal(await b.getByText(words.en.audience_ws.command_failed, { exact: true }).count(), 0);
	await press(b, 'Next slide'); await heading(o, 'Water');
	console.log('- a click whose answer got lost');
	// Twenty seconds without a line: the server pauses, and the presenter reads how to go on.
	await b.context().setOffline(true); await b.waitForTimeout(20_000); await b.context().setOffline(false);
	await everywhere(b, 'was-away', (language) => b.getByText(words[language].audience_ws.was_away, { exact: true }).waitFor({ timeout: 30_000 }));
	await b.getByRole('button', { name: words.en.audience_ws.go_on, exact: true }).click();
	await b.getByText(words.en.audience_ws.was_away, { exact: true }).waitFor({ state: 'detached' });
	await press(b, 'Previous slide'); await heading(o, 'Beds'); await press(b, 'Next slide'); await heading(o, 'Water');
	console.log('- the presenter comes back after a lost line and goes on');
	await b.close();
	await o.getByText(words.en.audience_ws.gone_title, { exact: true }).waitFor({ timeout: 45_000 });
	await everywhere(o, 'gone', (language) => o.getByText(words[language].audience_ws.gone_title, { exact: true }).waitFor());
	await press(o, 'Take over');
	await o.getByText(words.en.audience_ws.gone_title, { exact: true }).waitFor({ state: 'detached' });
	const back = await tab(ben);
	await watch(back, room); await heading(back, 'Water');
	await o.locator('.room-stage').click({ position: { x: 5, y: 5 } }); await o.keyboard.press('ArrowLeft'); await heading(back, 'Beds');
	console.log('- whoever started it takes it back, and the others go on watching');
	await press(o, 'End presentation');
	await back.getByText(words.en.audience_ws.over_title, { exact: true }).waitFor({ timeout: 30_000 });

	// ---- The start arrives, its answer doesn't, and the page is loaded anew ----
	let lost = '';
	await o.route(/\/api\/workspace\/presentations$/, async (route) => { lost = (await (await route.fetch()).json()).id; await route.abort(); }, { times: 1 });
	await start('garden').then(() => assert.fail('the answer was lost'), () => {});
	assert(lost); await o.reload(); await o.locator('.main-content').first().waitFor({ timeout: 90_000 });
	assert.equal(await start('garden'), lost, 'the same presentation, not a second one');
	await press(o, 'Next slide'); await heading(o, 'Beds');
	// Its end arrives, the answer to that doesn't, and then the page hears that it is over. Nothing is unsure any more.
	{
		const address = new RegExp(`/api/workspace/presentations/${lost}\\?edition`);
		let done, waiting; const over = new Promise((go) => { done = go; }), asks = new Promise((go) => { waiting = go; });
		await o.route(address, async (route) => {
			if (route.request().method() === 'POST') { await route.fetch(); done(); await route.abort(); return; }
			waiting(); await over;
			const answer = await route.fetch();
			await o.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor();
			await route.fulfill({ response: answer });
		});
		await asks; await press(o, 'End presentation');
		await o.getByText(words.en.audience_ws.over_title, { exact: true }).waitFor({ timeout: 30_000 });
		await o.getByText(words.en.audience_ws.no_answer, { exact: true }).waitFor({ state: 'detached' });
		await o.unroute(address);
	}
	console.log('- a start whose answer got lost is found again after loading the page anew');

	// ---- Where only staff may write ----
	const news = await start('news');
	await join('news'); await watch(back, news); await heading(back, 'Garden plan');
	if (!await back.getByText(words.en.audience_ws.cannot_ask, { exact: true }).isVisible()) await back.getByRole('button', { name: /^Questions/ }).first().click();
	await everywhere(back, 'only-watching', (language) => back.getByText(words[language].audience_ws.cannot_ask, { exact: true }).waitFor());
	assert.equal(await back.getByRole('button', { name: 'Post question', exact: true }).count(), 0);
	await press(o, 'More options');
	await o.getByRole('menuitem', { name: /^Pass control…/ }).click();
	await o.getByLabel('New presenter', { exact: true }).selectOption(String(ben.id));
	await o.getByRole('dialog').getByRole('button', { name: 'Pass control', exact: true }).click();
	await o.getByText(words.en.audience_ws.cannot_present, { exact: true }).first().waitFor();
	await app.picture(o, 'cannot-present');
	await o.waitForTimeout(3000);
	assert(await o.getByText(words.en.audience_ws.cannot_present, { exact: true }).first().isVisible(), 'the reason stays until it is read');
	console.log('- in an announcement channel a member watches, and nobody hands them the slides');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('presenting to a channel: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
