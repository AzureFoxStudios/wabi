// A comment on a shared file can be deleted by who wrote it and by the owner of the file, with the answers under it.
// It asks when answers of others go too, also one that came while the question stood there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { create, open } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '400' });
const LANGUAGES = ['en', 'es', 'th'];
const words = Object.fromEntries(await Promise.all(LANGUAGES.map(async (language) => [language, JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'))])));
const panel = (page) => page.locator('.workspace-reviews');
const row = (page, text) => page.locator('.workspace-review').filter({ has: page.locator('.workspace-review__body').getByText(text, { exact: true }) });
const button = (place, name) => place.getByRole('button', { name, exact: true });
const bodies = (page) => page.locator('.workspace-review__body').allTextContents();
const reads = (page, ...texts) => page.waitForFunction((texts) => JSON.stringify([...document.querySelectorAll('.workspace-review__body')].map((one) => one.textContent)) === texts, JSON.stringify(texts), { timeout: 30_000 });
const question = (page) => page.getByRole('alertdialog', { name: /^(Delete this comment\?|¿Eliminar este comentario\?|ลบความคิดเห็นนี้ไหม)$/ });
const field = (page) => panel(page).locator('textarea').first();
async function say(page, text, under) {
	if (under) await button(row(page, under), 'Reply').click();
	await field(page).fill(text);
	await button(page.locator('.workspace-reviews__composer'), 'Comment').click();
	await row(page, text).waitFor({ timeout: 30_000 });
}
/** The same screen in every language, on a desk and as narrow as a phone. */
async function everywhere(page, name, look) {
	for (const language of LANGUAGES) {
		for (let tries = 0; tries < 3 && await page.evaluate(() => document.documentElement.lang) !== language; tries++) await app.setLanguage(page, language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await app.resize(page, viewport);
			const seen = await look(words[language].office.comments, words[language].common);
			assert.doesNotMatch(seen, /office\.\w|\{\w+/, `${name} ${language}${size}`);
			const over = await panel(page).evaluate((node) => node.scrollWidth - node.clientWidth);
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
			await app.picture(page, `${name}-${language}${size}`);
		}
		await page.setViewportSize({ width: 1280, height: 900 });
		// The scratchpad beside it changes its words along.
		await page.locator('.scratch-status').getByText(words[language].locality.saved_on_device, { exact: true }).waitFor({ timeout: 10_000 });
	}
	await app.setLanguage(page, 'en');
}

const errors = [];
try {
	const owner = await app.api.register('owner'), anna = await app.api.register('anna'), ben = await app.api.register('ben'), cleo = await app.api.register('cleo');
	for (const person of [anna, ben, cleo]) await app.api('/server-center/reception/complete', { token: person.token });
	const tab = async (person) => { const page = await app.tab(await app.device(), person); page.on('pageerror', (error) => errors.push(error.message)); page.on('console', (line) => { if (line.text().includes('[i18n]')) console.log(line.text()); }); return page; };
	const a = await tab(anna), b = await tab(ben), c = await tab(cleo);
	const file = await create(a, 'documents', 'Trip');
	await open(a, 'documents', file);
	await button(a, 'Share…').click();
	const share = a.getByRole('dialog', { name: /^Share / });
	for (const [person, role] of [[ben, 'commenter'], [cleo, 'editor']]) {
		await share.getByLabel('Person', { exact: true }).selectOption(String(person.id));
		await share.getByLabel(words.en.office.share.person_may, { exact: true }).selectOption(role);
		await button(share, 'Add person').click();
	}
	await button(share, 'Share').click(); await share.waitFor({ state: 'hidden' });
	for (const page of [b, c]) await open(page, 'documents', file);
	for (const page of [a, b, c]) { await page.getByRole('button', { name: /^(Comments|Review)/ }).first().click(); await panel(page).waitFor(); }

	// ---- Your own, alone: no question ----
	await say(b, 'Typo in line 2');
	await button(row(b, 'Typo in line 2'), 'Delete').click();
	await reads(b); await reads(a); await reads(c);
	console.log('- somebody deletes their own comment, and it is gone for everybody');

	// ---- Who sees the button ----
	await say(b, 'Which boat?'); await reads(a, 'Which boat?'); await reads(c, 'Which boat?');
	await say(b, 'The blue one?', 'Which boat?'); await reads(a, 'Which boat?', 'The blue one?');
	await say(a, 'The early one', 'The blue one?'); await reads(b, 'Which boat?', 'The blue one?', 'The early one'); await reads(c, 'Which boat?', 'The blue one?', 'The early one');
	const canDelete = async (page) => { const found = []; for (const text of await bodies(page)) if (await button(row(page, text), 'Delete').count()) found.push(text); return found; };
	assert.deepEqual([await canDelete(a), await canDelete(b), await canDelete(c)], [['Which boat?', 'The blue one?', 'The early one'], ['Which boat?', 'The blue one?'], []], 'the owner all, others their own, an editor no more than that');

	assert.equal(await row(b, 'The early one').locator('.workspace-review__to').innerText(), 'Reply to ben: The blue one?');

	// ---- Answers of others go too: one question. An answer that comes meanwhile is asked about as well ----
	await everywhere(b, 'question', async (own, common) => {
		await button(row(b, 'Which boat?'), common.delete).click();
		await question(b).waitFor();
		const text = await question(b).innerText();
		await app.picture(b, `dialog-${await b.evaluate(() => document.documentElement.lang)}-${await b.evaluate(() => innerWidth)}`);
		await button(question(b), common.cancel).click(); await question(b).waitFor({ state: 'hidden' });
		return text;
	});
	assert.equal((await bodies(b)).length, 3, 'Cancel deletes nothing');
	await button(row(b, 'Which boat?'), 'Delete').click();
	assert.match(await question(b).innerText(), /The reply from anna goes too\./);
	await b.route(/\/artifacts\/[^/]+\/(reviews|sync)$/, async (route) => { if (route.request().url().endsWith('/reviews')) await new Promise((go) => setTimeout(go, 1500)); await route.continue(); });
	await button(question(b), 'Delete comment').click();
	await say(c, 'Or the ferry', 'Which boat?');
	await question(b).getByText('The 2 replies from anna and cleo go too.').waitFor({ timeout: 30_000 });
	await b.unroute(/\/artifacts\/[^/]+\/(reviews|sync)$/);
	assert.equal((await bodies(a)).length, 4, 'nothing went yet');
	// ---- Cleo writes an answer that isn't sent, and meanwhile the comment goes ----
	await button(row(c, 'The early one'), 'Reply').click(); await field(c).fill('Too early for me');
	await button(question(b), 'Delete comment').click();
	await reads(b); await reads(a); await reads(c);
	await everywhere(c, 'parent-gone', async (own) => {
		await panel(c).getByText(own.parent_gone).waitFor();
		assert(await button(panel(c), own.send).isDisabled());
		return panel(c).innerText();
	});
	assert.equal(await field(c).inputValue(), 'Too early for me');
	await button(panel(c), 'New comment instead').click();
	await button(panel(c).locator('.workspace-reviews__composer'), 'Comment').click();
	await reads(a, 'Too early for me');
	console.log('- answers of others go after one question, and an answer that lost its comment is kept');

	// ---- The owner deletes what somebody else wrote, whose page doesn't know it yet ----
	await reads(c, 'Too early for me');
	await button(row(a, 'Too early for me'), 'Delete').click(); await reads(a); await reads(c);
	assert.equal(await question(a).count(), 0, 'nobody else answered, so there is no question');
	for (const language of LANGUAGES) {
		await say(c, `Gone ${language}`); await reads(a, `Gone ${language}`);
		await app.setLanguage(c, language);
		let go; const held = new Promise((done) => { go = done; });
		await c.route(/\/artifacts\/[^/]+\/sync$/, async (route) => { await held; await route.continue(); });
		await button(row(a, `Gone ${language}`), 'Delete').click(); await reads(a);
		const asked = c.waitForResponse((answer) => answer.url().endsWith('/reviews'));
		await button(row(c, `Gone ${language}`), words[language].office.comments.resolve).click();
		assert.equal((await asked).status(), 410); go();
		await c.getByText(words[language].office.comments.gone).first().waitFor();
		await app.picture(c, `gone-${language}`);
		await reads(c);
		await c.unroute(/\/artifacts\/[^/]+\/sync$/);
		await app.setLanguage(c, 'en');
	}
	console.log('- the owner deletes what somebody else wrote, and who still sees it hears what happened');

	// ---- Ben answered himself on the phone, and his computer doesn't know it yet ----
	const phone = await tab(ben);
	await open(phone, 'documents', file);
	await phone.getByRole('button', { name: /^(Comments|Review)/ }).first().click(); await panel(phone).waitFor();
	await say(phone, 'Who drives?'); await reads(b, 'Who drives?');
	{
		let go; const held = new Promise((done) => { go = done; });
		await b.route(/\/artifacts\/[^/]+\/sync$/, async (route) => { await held; await route.continue(); });
		await say(phone, 'I can', 'Who drives?');
		const asked = b.waitForResponse((answer) => answer.url().endsWith('/reviews'));
		await button(row(b, 'Who drives?'), 'Delete').click();
		assert.equal((await asked).status(), 409); go();
		await question(b).getByText('The reply from ben goes too.').waitFor({ timeout: 30_000 });
		await b.unroute(/\/artifacts\/[^/]+\/sync$/);
	}
	await button(question(b), 'Cancel').click(); await question(b).waitFor({ state: 'hidden' });
	assert.deepEqual(await bodies(b), ['Who drives?', 'I can']);
	// An answer under a resolved comment still counts above.
	await button(row(a, 'Who drives?'), 'Resolve').click();
	await a.getByRole('button', { name: 'Review, 1 open', exact: true }).waitFor({ timeout: 30_000 });
	await button(row(b, 'Who drives?'), 'Delete').click(); await reads(b); await reads(a); await reads(phone);
	assert.equal(await question(b).count(), 0, 'all of it is his own, and he saw it');
	await phone.context().close();
	console.log('- an answer of their own from another device is asked about too');

	const pretend = (change) => b.route(/\/artifacts\/[^/]+\/sync$/, async (route) => {
		const answer = await route.fetch(), body = await answer.json();
		change(body);
		// Taken away while the server was answering: then the browser has let the request through by itself.
		await route.fulfill({ response: answer, json: body }).catch((error) => { if (!String(error).includes('already handled')) throw error; });
	});

	// ---- Full, and room again ----
	const put = (action) => app.api(`/workspace/artifacts/${file.id}/reviews`, { token: anna.token, body: action });
	const ids = Array.from({ length: 200 }, () => crypto.randomUUID());
	for (const [at, id] of ids.entries()) assert.equal((await put({ action: 'add', id, kind: 'comment', body: `Point ${at + 1}` })).status, 200);
	await everywhere(b, 'full', async (own) => { const hint = panel(b).locator('.workspace-reviews__hint--stop'); await hint.waitFor({ timeout: 30_000 }); assert((await hint.innerText()).includes('200')); return hint.innerText(); });
	await field(b).fill('One more');
	assert(await button(panel(b).locator('.workspace-reviews__composer'), 'Comment').isDisabled());
	await button(row(a, 'Point 1'), 'Resolve').click();
	await panel(b).locator('.workspace-reviews__hint--stop').waitFor({ state: 'hidden', timeout: 30_000 });
	await button(panel(b).locator('.workspace-reviews__composer'), 'Comment').click();
	await row(b, 'One more').waitFor({ timeout: 30_000 });
	console.log('- 200 open ones are the limit, and a resolved one makes room');
	// Full again, and Ben's page hasn't heard yet: the server says no, and he reads why.
	let heard = false;
	await pretend((body) => { if (!heard) body.reviews.find((item) => item.body === 'Point 2').state = 'resolved'; });
	await b.route(/\/artifacts\/[^/]+\/reviews$/, async (route) => { heard = true; await route.continue(); });
	await panel(b).locator('.workspace-reviews__hint--stop').waitFor({ state: 'hidden', timeout: 30_000 });
	await field(b).fill('Too late');
	const late = b.waitForResponse((response) => /\/reviews$/.test(new URL(response.url()).pathname), { timeout: 30_000 });
	await button(panel(b).locator('.workspace-reviews__composer'), 'Comment').click();
	assert.equal((await late).status(), 400);
	await panel(b).locator('.workspace-reviews__hint--stop').getByText('200 comments are still open').waitFor({ timeout: 30_000 });
	await b.waitForTimeout(1000); await app.picture(b, 'too-late');
	assert.equal(await b.getByText(words.en.office.trouble.refused.title.split('{')[0]).count(), 0, 'nothing about a document the server refuses');
	assert.equal(await field(b).inputValue(), 'Too late');
	// The same with the comments closed before the answer is there: then it stands above the document.
	heard = false; await b.unroute(/\/artifacts\/[^/]+\/reviews$/);
	await panel(b).locator('.workspace-reviews__hint--stop').waitFor({ state: 'hidden', timeout: 30_000 });
	let go; const closed = new Promise((done) => { go = done; });
	await b.route(/\/artifacts\/[^/]+\/reviews$/, async (route) => { await closed; heard = true; await route.continue(); });
	await button(panel(b).locator('.workspace-reviews__composer'), 'Comment').click();
	await button(panel(b), words.en.office.comments.close).click(); await panel(b).waitFor({ state: 'detached' }); go();
	await b.getByText('200 comments are still open').waitFor({ timeout: 30_000 }); await app.picture(b, 'too-late-closed');
	assert.equal(await b.getByText(words.en.office.trouble.refused.title.split('{')[0]).count(), 0);
	await b.getByRole('button', { name: /^Review/ }).first().click(); await panel(b).waitFor();
	assert.equal(await field(b).inputValue(), 'Too late');
	await b.unroute(/\/artifacts\/[^/]+\/sync$/); await b.unroute(/\/artifacts\/[^/]+\/reviews$/);
	await button(panel(b).locator('.workspace-reviews__composer'), 'Discard draft').click();
	console.log('- who comes a moment too late reads that the file is full, and keeps the text');

	// ---- In a frozen file ----
	await a.getByRole('button', { name: 'Documents options', exact: true }).click();
	await a.getByRole('menuitem', { name: words.en.office.menu.freeze }).click();
	await button(a.getByRole('alertdialog'), words.en.office.menu.freeze).click();
	await b.waitForFunction(() => document.querySelector('.cm-content')?.getAttribute('contenteditable') === 'false', undefined, { timeout: 30_000 });
	// Ben may only read by now. His own words he can still take away.
	const may = async (role) => {
		// The editor can be closed for a moment for other reasons, so the server says when it is frozen: that changes the sharing, too.
		let body;
		for (const end = Date.now() + 30_000; body?.meta.mode !== 'snapshot'; await b.waitForTimeout(50)) {
			assert(Date.now() < end, 'the file was never frozen');
			({ body } = await app.api(`/workspace/artifacts/${file.id}/sync`, { token: anna.token, body: { vector: '' } }));
		}
		const done = await app.api(`/workspace/artifacts/${file.id}/access`, { token: anna.token, body: { expectedRevision: body.meta.accessRevision, grants: { ...body.meta.grants, [ben.id]: role }, channelId: null, channelRole: 'viewer', mode: 'snapshot' } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
	};
	await may('viewer'); await field(b).waitFor({ state: 'detached', timeout: 30_000 });
	assert.deepEqual(await canDelete(b), ['One more']);
	await button(row(b, 'One more'), 'Delete').click();
	await row(b, 'One more').waitFor({ state: 'detached' }); await row(a, 'One more').waitFor({ state: 'detached', timeout: 30_000 });
	await may('commenter'); await field(b).waitFor({ timeout: 30_000 });
	console.log('- a comment can go from a frozen file too, also when its writer only reads by now');

	// ---- 500 altogether, and a server from before, which can't delete and counts all of them ----
	const limit = (own) => own.replace('{max, number}', '').split(/\s{2}|\d/)[0];
	await pretend((body) => { body.reviews = Array.from({ length: 500 }, (_, at) => ({ ...body.reviews[1], id: String(at), state: 'resolved', parentId: null })); });
	await b.locator('.workspace-reviews__hint--stop').getByText('500').waitFor({ timeout: 30_000 });
	await everywhere(b, 'kept', async (own) => { const text = await panel(b).locator('.workspace-reviews__hint--stop').innerText(); assert(text.startsWith(limit(own.full)) && text.endsWith(own.full_delete), text); return text; });
	await b.unroute(/\/artifacts\/[^/]+\/sync$/);
	await pretend((body) => { delete body.meta.reviewDelete; body.reviews = body.reviews.slice(0, 200).map((item) => ({ ...item, authorUserId: Number(ben.id), state: 'resolved' })); });
	await b.locator('.workspace-reviews__hint--stop').getByText('200').waitFor({ timeout: 30_000 });
	assert.equal(await panel(b).locator('.workspace-reviews__hint--stop').innerText(), words.en.office.comments.full.replace('{max, number}', '200'));
	assert.equal(await button(panel(b), 'Delete').count(), 0, 'nothing is offered that the server refuses');
	console.log('- 500 altogether, and an older server is taken as it is');
	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('comments can go: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
