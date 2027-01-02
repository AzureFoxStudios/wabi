// What somebody typed and has not sent stays: on another page of the project, after a reload, beside a
// second window, and when the answer of the server got lost. Cancel asks before it throws something
// away, and signing out erases it all from the device.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { view } from './project-view.mjs';
import { startApp } from './signed-in-page.mjs';
import { openSettings, openWorkspace, waitForAppShell } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api } = app;
const ok = (what) => console.log(`ok  ${what}`);
const errors = [];
const SLOW_PAGE = 90_000;
const question = (page) => page.getByRole('alertdialog');
const discard = (page, yes) => question(page).getByRole('button', { name: yes ? 'Discard' : 'Cancel', exact: true }).click();
const kept = (page) => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('wabi.draft.v1:')).length);
/** A browser question on reload would mean that something is not kept. */
const asked = [];

async function project(page) {
	const tabs = page.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		await page.getByText('New kitchen', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 5000 }).catch(() => {});
	}
	await tabs.waitFor();
}
async function reload(page) {
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page, { timeout: SLOW_PAGE });
}
/** On a narrow stage the views of the Planner are in one menu. */
async function journal(page) {
	await openWorkspace(page, { view: 'planner', label: 'Planner' });
	await page.getByRole('button', { name: /^View: / }).click();
	await page.getByRole('menuitemradio', { name: 'Journal' }).click();
}
/** The server gets the next request of this kind, and its answer never comes back. */
async function loseAnswer(page, path, method = 'POST') {
	let lost = 0;
	await page.route(path, async (route) => {
		if (route.request().method() !== method || lost) return route.continue();
		lost++;
		await route.fetch();
		await route.abort('connectionreset');
	});
	return async () => { while (!lost) await page.waitForTimeout(50); };
}
function watch(page) {
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('dialog', (dialog) => { asked.push(dialog.type()); void dialog.accept(); });
	return page;
}

try {
	const hana = await api.register('hana');
	const made = (await api('/channels', { token: hana.token, body: { name: 'New kitchen', channel_type: 'planning' } })).body;
	const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
	const list = async (what) => (await api(`/projects/${room}/${what}`, { token: hana.token, method: 'GET' })).body;
	const floor = (await api(`/projects/${room}/tasks`, { token: hana.token, body: { operationId: randomUUID(), title: 'Lay the floor', status: 'todo', priority: 'medium', description: 'Oak' } })).body.taskId;

	const context = await app.device({ deviceScaleFactor: 1 });
	const page = watch(await app.tab(context, hana, { remember: true }));
	await project(page);

	// A new card, a reload, and the line that brings it back.
	const card = page.getByRole('dialog').filter({ has: page.locator('#card-title') });
	const waiting = page.locator('.unfinished');
	await page.locator('.board-lanes [data-lane="todo"] .add-card-btn').click();
	await card.locator('#card-title').fill('Order the tiles');
	await card.locator('#card-description').fill('The grey ones, two boxes more than we need');
	await card.getByText('Draft kept', { exact: false }).waitFor();
	await app.picture(page, 'drafts-1-card');
	await reload(page);
	await project(page);
	await waiting.getByText('Not sent yet: Order the tiles').waitFor();
	await app.picture(page, 'drafts-2-waiting');
	await waiting.getByRole('button', { name: 'Go on writing' }).click();
	assert.equal(await card.locator('#card-title').inputValue(), 'Order the tiles');
	assert.equal(await card.locator('#card-description').inputValue(), 'The grey ones, two boxes more than we need');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	await waiting.waitFor({ state: 'detached' });
	assert.deepEqual((await list('tasks')).tasks.map((one) => one.title).sort(), ['Lay the floor', 'Order the tiles']);
	assert.equal(await kept(page), 0);
	ok('a new card is back after a reload, and is saved once');

	// A new card stays in the lane it was begun in.
	await page.locator('.board-lanes [data-lane="in_progress"] .add-card-btn').click();
	await card.locator('#card-title').fill('Seal the edges');
	await card.locator('#card-due').fill('2027-03-04');
	await reload(page);
	await project(page);
	await waiting.getByRole('button', { name: 'Go on writing' }).click();
	assert.equal(await card.locator('#card-due').inputValue(), '2027-03-04');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	assert.equal((await list('tasks')).tasks.find((one) => one.title === 'Seal the edges').status, 'in_progress');
	ok('a new card keeps its lane and its date');

	// A card that somebody else changes while the words wait: both are there.
	await page.locator('.board-lanes').getByText('Lay the floor').first().click();
	await card.locator('#card-notes').fill('Start at the window');
	await reload(page);
	const rename = async (title) => {
		const now = await list(`tasks/${floor}`);
		assert.equal((await api(`/projects/${room}/tasks/${floor}`, { token: hana.token, method: 'PUT', body: { expectedRevision: now.revision, title, description: now.description, status: now.status, priority: now.priority } })).status, 200);
	};
	await rename('Lay the oak floor');
	await project(page);
	// The board can have read its cards just before that.
	await page.locator('.board-lanes').getByText('Lay the oak floor').first().waitFor();
	await waiting.getByRole('button', { name: 'Go on writing' }).click();
	assert.equal(await card.locator('#card-title').inputValue(), 'Lay the oak floor');
	assert.equal(await card.locator('#card-notes').inputValue(), 'Start at the window');
	await card.getByRole('button', { name: 'Cancel', exact: true }).click();
	await discard(page, false);
	assert.equal(await card.locator('#card-notes').inputValue(), 'Start at the window');
	await card.getByRole('button', { name: 'Cancel', exact: true }).click();
	await discard(page, true);
	await card.waitFor({ state: 'detached' });
	await waiting.waitFor({ state: 'detached' });
	ok('words on a card go onto the newer card, and Cancel asks first');

	// It changes while the card is open, as for somebody who opens it just before the board has the news. Saving
	// doesn't bring the old title back, also when the newer card can't be read at once.
	const reads = (url) => /\/tasks(\?|$)/.test(url.pathname + url.search);
	// One route for all of it: a request that is on its way while its route is taken away gets no answer for 15 seconds.
	let signal = 'none';
	const waits = [];
	await page.route(reads, (route) => {
		if (route.request().method() !== 'GET' || signal === 'there') return route.continue();
		if (signal === 'slow') return void waits.push(route);
		return route.abort('connectionreset');
	});
	await page.locator('.board-lanes').getByText('Lay the oak floor').first().click();
	await card.locator('#card-notes').fill('Start at the door');
	await rename('Lay the walnut floor');
	assert.equal(await card.locator('#card-title').inputValue(), 'Lay the oak floor');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('Somebody changed this meanwhile', { exact: false }).waitFor();
	assert.equal((await list(`tasks/${floor}`)).title, 'Lay the walnut floor');
	assert.equal(await page.locator('.board-lanes').getByText('Lay the oak floor').count(), 1);
	signal = 'there';
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('updated this card', { exact: false }).waitFor();
	assert.equal(await card.locator('#card-title').inputValue(), 'Lay the walnut floor');
	assert.equal(await card.locator('#card-notes').inputValue(), 'Start at the door');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	const laid = await list(`tasks/${floor}`);
	assert.deepEqual([laid.title, laid.notes], ['Lay the walnut floor', 'Start at the door']);
	ok('a card that changes while somebody writes on it keeps the new title and the new words');

	// Refresh without signal says so, and the board stays. Also when the board looks again by itself before the answer.
	const lane = page.locator('.board-lanes').getByText('Lay the walnut floor');
	await lane.waitFor();
	// It looks once more right after the save. What counts is a look that comes after the press.
	await page.waitForTimeout(800);
	signal = 'slow';
	await page.getByRole('button', { name: 'Refresh board' }).click();
	const held = async (more) => { for (let tries = 0; tries < 100 && waits.length <= more; tries++) await page.waitForTimeout(50); };
	await held(0);
	await rename('Lay the ash floor');
	await held(waits.length);
	// Others on the page look too; the board a quarter of a second after the news.
	await page.waitForTimeout(800);
	signal = 'none';
	for (const route of waits) await route.abort('connectionreset');
	const notice = page.locator('.board-notice');
	await notice.getByText('Could not load the shared board.').waitFor();
	assert.equal(await lane.count(), 1);
	signal = 'there';
	// The board also looks again by itself once the signal is back, and may take the notice away before the press lands.
	await notice.getByRole('button', { name: 'Retry' }).click({ timeout: 5_000 }).catch(async (cause) => { if (await notice.count()) throw cause; });
	await notice.waitFor({ state: 'detached' });
	await page.locator('.board-lanes').getByText('Lay the ash floor').waitFor();
	ok('the board stays when it is refreshed without signal');

	// A decision: to another page and back, a reload, and an answer that got lost.
	await view(page, 'Decisions');
	const decision = page.locator('.decision-form');
	await page.getByRole('button', { name: 'New decision', exact: true }).click();
	await decision.locator('textarea, input').first().fill('Which colour for the walls?');
	await decision.getByLabel('The answer').fill('Sage green');
	await view(page, 'Reviews');
	assert.equal(await question(page).count(), 0);
	await page.locator('.project-tabs .view-group').first().click();
	await page.getByRole('menuitemradio', { name: /Decisions/ }).getByText('Draft', { exact: true }).waitFor();
	await app.picture(page, 'drafts-3-menu');
	await page.keyboard.press('Escape');
	await view(page, 'Decisions');
	assert.equal(await decision.getByLabel('The answer').inputValue(), 'Sage green');
	const gone = await loseAnswer(page, '**/decisions');
	await decision.getByRole('button', { name: 'Save as agreed' }).click();
	await gone();
	await decision.getByRole('alert').or(decision.locator('.w-notice')).first().waitFor();
	await reload(page);
	await project(page);
	await view(page, 'Decisions');
	await page.locator('.decisions').getByText('Sage green').waitFor();
	await decision.waitFor({ state: 'detached' });
	assert.equal(await kept(page), 0);
	assert.equal((await list('decisions')).decisions.length, 1);
	ok('a decision survives another page, and one whose answer got lost is no draft after a reload');

	// A comment whose answer got lost is not made twice, and nobody else is blamed for it.
	const sink = (await api(`/projects/${room}/reviews`, { token: hana.token, body: { operationId: randomUUID(), title: 'Look at the sink', kind: 'other', summary: 'It drips', items: [], checks: [] } })).body;
	await view(page, 'Reviews');
	const row = page.locator('article.review').filter({ hasText: 'Look at the sink' });
	const comments = async () => (await list('reviews')).reviews.find((one) => one.reviewId === sink.reviewId).verdicts.map((one) => one.note);
	const said = await loseAnswer(page, '**/verdicts');
	await row.locator('textarea').fill('Still dripping');
	await row.getByRole('button', { name: 'Comment', exact: true }).click();
	await said();
	await page.getByText('The server didn’t answer', { exact: false }).waitFor();
	await reload(page);
	await project(page);
	await view(page, 'Reviews');
	await row.getByText('Still dripping').waitFor();
	await page.waitForFunction(() => document.querySelector('article.review textarea')?.value === '');
	assert.deepEqual(await comments(), ['Still dripping']);
	// Pressed again instead of a reload.
	await page.unroute('**/verdicts');
	const saidAgain = await loseAnswer(page, '**/verdicts');
	await row.locator('textarea').fill('Dripping more');
	await row.getByRole('button', { name: 'Comment', exact: true }).click();
	await saidAgain();
	await page.getByText('The server didn’t answer', { exact: false }).waitFor();
	await row.getByRole('button', { name: 'Comment', exact: true }).click();
	await page.waitForFunction(() => document.querySelector('article.review textarea')?.value === '');
	assert.deepEqual(await comments(), ['Still dripping', 'Dripping more']);
	// The answer to a comment gets lost, and then it is Approve that is pressed: both are there, and nobody else is blamed.
	await page.unroute('**/verdicts');
	const saidLast = await loseAnswer(page, '**/verdicts');
	await row.locator('textarea').fill('Looks good');
	await row.getByRole('button', { name: 'Comment', exact: true }).click();
	await saidLast();
	await page.getByText('The server didn’t answer', { exact: false }).waitFor();
	await row.getByRole('button', { name: /^Approve/ }).click();
	await row.waitFor({ state: 'detached' });
	await page.unroute('**/verdicts');
	const sinkNow = (await list('reviews')).reviews.find((one) => one.reviewId === sink.reviewId);
	assert.equal(sinkNow.state, 'approved');
	assert.deepEqual(sinkNow.verdicts.slice(-2).map((one) => [one.verdict, one.note]), [['comment', 'Looks good'], ['approve', 'Looks good']]);
	ok('a comment whose answer got lost is there once, and the approval after it goes out');

	// The same with a card: Save without an answer, then Archive.
	await page.locator('.project-tabs').getByText('Board', { exact: true }).click();
	await page.locator('.board-lanes').getByText('Seal the edges').first().click();
	await card.locator('#card-description').fill('Twice');
	const savedCard = await loseAnswer(page, '**/tasks/*', 'PUT');
	await card.getByRole('button', { name: 'Save card' }).click();
	await savedCard();
	await card.getByText('The server didn’t answer', { exact: false }).waitFor();
	await card.getByRole('button', { name: 'Archive', exact: true }).click();
	await question(page).getByRole('button', { name: 'Archive', exact: true }).click();
	await card.waitFor({ state: 'detached' });
	await page.unroute('**/tasks/*');
	const sealed = (await list('tasks')).tasks.find((one) => one.title === 'Seal the edges');
	assert.deepEqual([sealed.status, sealed.description], ['archived', 'Twice']);
	ok('a card whose answer got lost can still be archived');

	// A review and the work that is handed over.
	await view(page, 'Reviews');
	await page.getByRole('button', { name: 'Request review' }).click();
	const review = page.locator('.review-form');
	await review.getByLabel('Review title').fill('Colour of the wall');
	await review.getByLabel('Passed checks').fill('Measured both walls');
	await view(page, 'Workroom');
	await page.getByRole('button', { name: 'Hand over a card' }).click();
	const offer = page.locator('.offer-form');
	await offer.getByLabel('Remaining work').fill('All of it');
	await view(page, 'Automations');
	await page.getByRole('button', { name: 'New automation' }).click();
	const rule = page.locator('.rule-form');
	await rule.getByLabel('Name', { exact: true }).fill('Something is broken');
	await page.waitForTimeout(600);
	await reload(page);
	await project(page);
	await page.locator('.project-tabs').getByText('Board', { exact: true }).click();
	assert.equal(await waiting.count(), 3);
	await view(page, 'Reviews');
	assert.equal(await review.getByLabel('Review title').inputValue(), 'Colour of the wall');
	assert.equal(await review.getByLabel('Passed checks').inputValue(), 'Measured both walls');
	await view(page, 'Workroom');
	assert.equal(await offer.getByLabel('Remaining work').inputValue(), 'All of it');
	await view(page, 'Automations');
	assert.equal(await rule.getByLabel('Name', { exact: true }).inputValue(), 'Something is broken');
	ok('a review, a handover and an automation are there after a reload');

	// A second window writes in the same place: neither takes the other's words.
	const second = watch(await app.tab(context, hana, { remember: true }));
	await project(second);
	await view(second, 'Reviews');
	const other = second.locator('.review-form');
	assert.equal(await other.getByLabel('Review title').inputValue(), 'Colour of the wall');
	await view(page, 'Reviews');
	await other.getByLabel('Review title').fill('Colour of the door');
	await second.waitForTimeout(600);
	assert.equal(await review.getByLabel('Review title').inputValue(), 'Colour of the wall');
	await review.getByLabel('Review title').fill('Colour of the wall, north side');
	await page.waitForTimeout(600);
	await reload(page); await reload(second);
	for (const [tab, title] of [[page, 'Colour of the wall, north side'], [second, 'Colour of the door']]) {
		await project(tab);
		await view(tab, 'Reviews');
		assert.equal(await tab.locator('.review-form').getByLabel('Review title').inputValue(), title);
	}
	ok('two windows each keep what was typed in them');

	// The second window goes on with the card that is open in the first one. Neither loses its words.
	const boardOf = (tab) => tab.locator('.project-tabs').getByText('Board', { exact: true }).click();
	const cardIn = (tab) => tab.getByRole('dialog').filter({ has: tab.locator('#card-title') });
	const newCard = (tab) => tab.locator('.board-lanes [data-lane="todo"] .add-card-btn').click();
	await boardOf(page); await boardOf(second);
	await newCard(page);
	await card.locator('#card-title').fill('Buy milk');
	await page.waitForTimeout(600);
	await newCard(second);
	assert.equal(await cardIn(second).locator('#card-title').inputValue(), 'Buy milk');
	await cardIn(second).locator('#card-title').fill('Call the plumber');
	await second.waitForTimeout(600);
	await reload(page); await project(page); await boardOf(page);
	await waiting.getByText('Not sent yet: Buy milk').waitFor();
	await cardIn(second).getByRole('button', { name: 'Save card' }).click();
	await cardIn(second).waitFor({ state: 'detached' });
	await waiting.getByText('Not sent yet: Buy milk').waitFor();

	// The answer gets lost, a word is corrected, and it is sent again: one card, with the corrected word.
	// Four of them: the newest is on top, and the one that is not shown has a button.
	assert.match(await waiting.first().innerText(), /Buy milk/);
	await page.getByRole('button', { name: '1 more not sent yet' }).click();
	assert.equal(await waiting.count(), 4);
	await waiting.filter({ hasText: 'Buy milk' }).getByRole('button', { name: 'Go on writing' }).click();
	await card.locator('#card-title').fill('Buy milk and egs');
	let dropped = 0;
	await page.route('**/tasks', async (route) => {
		if (route.request().method() !== 'POST' || dropped) return route.continue();
		dropped++;
		await route.fetch();
		await route.abort('connectionreset');
	});
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('The server didn’t answer', { exact: false }).waitFor();
	await app.picture(page, 'drafts-5-no-answer');
	await card.locator('#card-title').fill('Buy milk and eggs');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	assert.deepEqual((await list('tasks')).tasks.map((one) => one.title).filter((one) => /milk|plumber/.test(one)).sort(), ['Buy milk and eggs', 'Call the plumber']);
	// A card that never went out waits in both windows. The second one writes something else: neither takes the other's place.
	await page.unroute('**/tasks');
	await page.route('**/tasks', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
	await newCard(page);
	await card.locator('#card-title').fill('Paint the door');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('The server didn’t answer', { exact: false }).waitFor();
	// A draft goes to the device a moment after the last key press.
	await page.waitForTimeout(600);
	await newCard(second);
	assert.equal(await cardIn(second).locator('#card-title').inputValue(), 'Paint the door');
	await cardIn(second).locator('#card-title').fill('Oil the hinges');
	await cardIn(second).getByRole('button', { name: 'Save card' }).click();
	await cardIn(second).waitFor({ state: 'detached' });
	await page.unroute('**/tasks');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	assert.deepEqual((await list('tasks')).tasks.map((one) => one.title).filter((one) => /door|hinges/.test(one)).sort(), ['Oil the hinges', 'Paint the door']);
	// The other way round: the second window saves the draft as it is, and the first one writes something else over it.
	await newCard(page);
	await card.locator('#card-title').fill('Fix the tap');
	await page.waitForTimeout(600);
	await newCard(second);
	assert.equal(await cardIn(second).locator('#card-title').inputValue(), 'Fix the tap');
	await cardIn(second).getByRole('button', { name: 'Save card' }).click();
	await cardIn(second).waitFor({ state: 'detached' });
	await card.locator('#card-title').fill('Clean the drain');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	assert.deepEqual((await list('tasks')).tasks.map((one) => one.title).filter((one) => /tap|drain/.test(one)).sort(), ['Clean the drain', 'Fix the tap']);
	// Only looked at in the second window, it leaves no copy there once the first one has sent it.
	await newCard(page);
	await card.locator('#card-title').fill('Empty the gutter');
	await page.waitForTimeout(600);
	await newCard(second);
	assert.equal(await cardIn(second).locator('#card-title').inputValue(), 'Empty the gutter');
	await reload(second);
	await project(second);
	await boardOf(second);
	await second.getByText('Not sent yet: Empty the gutter').waitFor();
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	await second.getByText('Not sent yet: Empty the gutter').waitFor({ state: 'detached' });
	// The first window's try never arrives, and the second one sends that draft. What is written over it then is a card of its own.
	await page.route('**/tasks', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
	await newCard(page);
	await card.locator('#card-title').fill('Prune the roses');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('The server didn’t answer', { exact: false }).waitFor();
	await page.waitForTimeout(600);
	await newCard(second);
	assert.equal(await cardIn(second).locator('#card-title').inputValue(), 'Prune the roses');
	await cardIn(second).getByRole('button', { name: 'Save card' }).click();
	await cardIn(second).waitFor({ state: 'detached' });
	await page.unroute('**/tasks');
	await card.locator('#card-title').fill('Clean the oven');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	assert.deepEqual((await list('tasks')).tasks.map((one) => one.title).filter((one) => /roses|oven/.test(one)).sort(), ['Clean the oven', 'Prune the roses']);
	// The same, and the first window has no signal. Pressed again, corrected or reloaded it still is a card of its own.
	for (const [theirs, mine, then] of [['Wax the skis', 'Fill the kettle', 'again'], ['Sweep the yard', 'Feed the cat', 'Feed the cats'], ['Mend the fence', 'Wash the car', 'reload']]) {
		await newCard(page);
		await card.locator('#card-title').fill(theirs);
		await page.waitForTimeout(600);
		await newCard(second);
		assert.equal(await cardIn(second).locator('#card-title').inputValue(), theirs);
		await cardIn(second).getByRole('button', { name: 'Save card' }).click();
		await cardIn(second).waitFor({ state: 'detached' });
		await page.route('**/tasks', (route) => (route.request().method() === 'POST' ? route.abort('connectionreset') : route.continue()));
		await card.locator('#card-title').fill(mine);
		await card.getByRole('button', { name: 'Save card' }).click();
		await card.getByText('The server didn’t answer', { exact: false }).waitFor();
		await page.unroute('**/tasks');
		if (then === 'reload') {
			await reload(page);
			await project(page);
			await boardOf(page);
			await page.locator('.unfinished').filter({ hasText: mine }).getByRole('button', { name: 'Go on writing' }).click();
			assert.equal(await card.locator('#card-title').inputValue(), mine);
		} else if (then !== 'again') await card.locator('#card-title').fill(then);
		await card.getByRole('button', { name: 'Save card' }).click();
		await card.waitFor({ state: 'detached' });
		const titles = (await list('tasks')).tasks.map((one) => one.title), now = then.startsWith('Feed') ? then : mine;
		assert.deepEqual([theirs, mine, now].map((one) => titles.filter((title) => title === one).length), [1, now === mine ? 1 : 0, 1], `${theirs} and ${now}`);
	}
	// The answer gets lost and somebody moves the card meanwhile. Pressed again it is still that card.
	await newCard(page);
	await card.locator('#card-title').fill('Hang the lamp');
	const hung = await loseAnswer(page, '**/tasks');
	await card.getByRole('button', { name: 'Save card' }).click();
	await hung();
	await card.getByText('The server didn’t answer', { exact: false }).waitFor();
	const lamp = (await list('tasks')).tasks.find((one) => one.title === 'Hang the lamp');
	assert.equal((await api(`/projects/${room}/tasks/${lamp.taskId}`, { token: hana.token, method: 'PUT', body: { expectedRevision: lamp.revision, title: lamp.title, description: lamp.description, status: 'in_progress', priority: lamp.priority } })).status, 200);
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	await page.unroute('**/tasks');
	assert.deepEqual((await list('tasks')).tasks.filter((one) => one.title === 'Hang the lamp').map((one) => one.status), ['in_progress']);
	ok('two windows with one draft, and a corrected word after a lost answer, make no wrong card');
	await second.close();

	// A form whose questions change while the answers wait, and an automation that somebody removes.
	const rules = (path, body, method = 'POST') => api(`/projects/${room}/automations${path}`, { token: hana.token, method, body });
	const ask = (...labels) => ({ kind: 'form', questions: labels.map((label) => ({ label, required: false })) });
	const makes = { title: 'Broken', description: '', priority: 'medium', assigneeUserId: null, dueInDays: null };
	const form = (await rules('', { operationId: randomUUID(), name: 'Report it', trigger: ask('What broke?', 'Since when?', 'Who saw it?'), card: makes, turnOn: true })).body;
	await view(page, 'Automations');
	await rule.getByRole('button', { name: 'Cancel', exact: true }).click();
	await discard(page, true);
	await page.locator('.rule').filter({ hasText: 'Report it' }).getByRole('button', { name: 'Open form' }).click();
	const answers = page.locator('form.fill');
	await answers.getByLabel('What broke?').fill('The tap');
	await answers.getByLabel('Who saw it?').fill('Ben');
	await boardOf(page);
	const changed = await rules(`/${form.ruleId}`, { expectedRevision: form.revision, state: 'on', name: 'Report it', trigger: ask('Who saw it?', 'Since when?'), card: makes }, 'PUT');
	assert.equal(changed.status, 200);
	await view(page, 'Automations');
	assert.equal(await answers.getByLabel('Who saw it?').inputValue(), 'Ben');
	assert.equal(await answers.getByLabel('Since when?').inputValue(), '');
	await answers.locator('.left').getByText('The tap').waitFor();
	await app.picture(page, 'drafts-6-questions');
	// And once more while the form is open: the server says no, and every answer is at its question again.
	await answers.getByLabel('Since when?').fill('Monday');
	const turned = await rules(`/${form.ruleId}`, { expectedRevision: changed.body.revision, state: 'on', name: 'Report it', trigger: ask('Since when?', 'Who saw it?'), card: makes }, 'PUT');
	assert.equal(turned.status, 200);
	await answers.locator('button[type="submit"]').click();
	await page.waitForFunction(() => document.querySelector('form.fill label')?.textContent.includes('Since when?'));
	assert.equal(await answers.getByLabel('Since when?').inputValue(), 'Monday');
	assert.equal(await answers.getByLabel('Who saw it?').inputValue(), 'Ben');
	await answers.locator('button[type="submit"]').click();
	await answers.waitFor({ state: 'detached' });
	const reported = (await list('tasks')).tasks.filter((one) => one.title === 'Broken');
	assert.equal(reported.length, 1);
	assert.match(reported[0].description, /Since when\?\*\*\nMonday[^]*Who saw it\?\*\*\nBen/);
	await page.locator('.rule').filter({ hasText: 'Report it' }).getByRole('button', { name: 'Change', exact: true }).click();
	await rule.getByLabel('Name', { exact: true }).fill('Report what is broken');
	await boardOf(page);
	assert.equal((await rules(`/${form.ruleId}`, { expectedRevision: (await list('automations')).automations.find((one) => one.ruleId === form.ruleId).revision, state: 'deleted' }, 'PUT')).status, 200);
	await view(page, 'Automations');
	await rule.getByText('Somebody removed this automation', { exact: false }).waitFor();
	assert.equal(await rule.getByLabel('Name', { exact: true }).inputValue(), 'Report what is broken');
	await rule.getByRole('button', { name: 'Save and enable' }).click();
	await page.locator('.rule').filter({ hasText: 'Report what is broken' }).waitFor();
	// A change whose answer got lost, and a word corrected after it: that is no change by somebody else.
	await page.locator('.rule').filter({ hasText: 'Report what is broken' }).getByRole('button', { name: 'Change', exact: true }).click();
	await rule.getByLabel('Name', { exact: true }).fill('Report the broken');
	const changedRule = await loseAnswer(page, '**/automations/*', 'PUT');
	await rule.locator('button[type="submit"]').click();
	await changedRule();
	await rule.getByText('The server didn’t answer', { exact: false }).waitFor();
	await rule.getByLabel('Name', { exact: true }).fill('Report broken things');
	await rule.locator('button[type="submit"]').click();
	await rule.waitFor({ state: 'detached' });
	await page.unroute('**/automations/*');
	assert.ok((await list('automations')).automations.some((one) => one.name === 'Report broken things'));
	ok('answers stay with their question, and a removed automation can be made again');

	// What the server says is what the person reads, and a line that is too long is named before it is sent.
	await view(page, 'Reviews');
	await review.getByLabel('Passed checks').fill(`Measured both walls\n${'x'.repeat(201)}`);
	await review.getByText('Line 2', { exact: false }).waitFor();
	await app.picture(page, 'drafts-7-too-long');
	await review.getByLabel('Passed checks').fill('Measured both walls');
	await page.route('**/reviews', (route) => route.request().method() === 'POST'
		? route.fulfill({ status: 403, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': route.request().headers().origin ?? '*', 'Access-Control-Allow-Credentials': 'true' }, body: JSON.stringify({ error: 'muted', code: 'muted' }) }) : route.continue());
	await review.locator('button[type="submit"]').click();
	await review.getByText('You are muted here', { exact: false }).waitFor();
	await app.picture(page, 'drafts-8-muted');
	await page.unroute('**/reviews');
	ok('a refusal is said in words, and a line that is too long before it is sent');

	// A reply whose answer got lost is posted once: pressed again, and after a reload.
	const talk = (await api('/channels', { token: hana.token, body: { name: 'tile_talk', channel_type: 'forum' } })).body;
	const forum = talk.channelId ?? talk.channel_id ?? talk.id ?? talk.channel?.channelId ?? talk.channel?.id;
	const thread = (await api(`/forum/${forum}/threads`, { token: hana.token, body: { title: 'Which grout?', body: 'Grey or white' } })).body;
	const posts = async () => (await api(`/forum/${forum}/threads/${thread.thread_id}/posts`, { token: hana.token, method: 'GET' })).body.posts.map((one) => one.body);
	const openThread = async () => {
		await page.getByText('tile_talk', { exact: true }).filter({ visible: true }).first().click();
		await page.locator('.forum-post-list').getByText('Which grout?', { exact: true }).click();
		await page.locator('.forum-article-title').filter({ hasText: 'Which grout?' }).waitFor();
	};
	const reply = page.locator('.forum-composer-textarea');
	await reload(page);
	await openThread();
	for (const [words, again] of [['Grey', false], ['Not white', true]]) {
		const posted = await loseAnswer(page, '**/posts');
		await page.locator('.forum-reply-open').click();
		await reply.fill(words);
		await page.getByRole('button', { name: 'Post reply', exact: true }).click();
		await posted();
		await page.locator('.forum-composer').getByText('The server didn’t answer', { exact: false }).waitFor();
		if (again) { await reload(page); await openThread(); } else await page.getByRole('button', { name: 'Post reply', exact: true }).click();
		await page.waitForFunction(() => !document.querySelector('.forum-composer-textarea')?.value);
		await page.unroute('**/posts');
	}
	assert.deepEqual(await posts(), ['Grey or white', 'Grey', 'Not white']);
	// A new thread whose answer got lost, and a word corrected after it: the form stays and says what happened.
	await page.locator('.forum-back').click();
	await page.getByRole('button', { name: 'New thread', exact: true }).click();
	await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Which tiles?');
	await reply.fill('Gray ones');
	const started = await loseAnswer(page, '**/threads');
	await page.getByRole('button', { name: 'Post thread', exact: true }).click();
	await started();
	await page.locator('.forum-composer').getByText('The server didn’t answer', { exact: false }).waitFor();
	await reply.fill('Grey ones');
	await page.getByRole('button', { name: 'Post thread', exact: true }).click();
	await page.locator('.forum-composer').getByText('Your first try did arrive', { exact: false }).waitFor();
	assert.equal(await reply.inputValue(), 'Grey ones');
	await page.getByRole('button', { name: 'Post thread', exact: true }).click();
	await page.locator('.forum-article-title').filter({ hasText: 'Which tiles?' }).waitFor();
	await page.unroute('**/threads');
	const threads = (await api(`/forum/${forum}/threads`, { token: hana.token, method: 'GET' })).body.threads;
	assert.deepEqual(threads.filter((one) => one.title === 'Which tiles?').map((one) => one.body).sort(), ['Gray ones', 'Grey ones']);
	ok('a reply whose answer got lost is posted once, and a corrected thread can still go out');

	// The journal: stepping to another day keeps what was written on this one.
	await journal(page);
	await page.getByRole('button', { name: /New entry/ }).first().click();
	const text = page.locator('.jr-text');
	await text.fill('The tiles came today');
	await page.getByRole('button', { name: 'Previous day' }).click();
	assert.equal(await text.count(), 0);
	await page.locator('.jr-crumb__back').click();
	await page.locator('.journal .unfinished').waitFor();
	await app.picture(page, 'drafts-4-journal');
	// Another view of the Planner closes the journal with the editor open. Back in the journal it is open again.
	await page.locator('.journal .unfinished').getByRole('button', { name: 'Go on writing' }).click();
	await text.fill('The tiles came today, all of them');
	await page.getByRole('button', { name: /^View: / }).click();
	await page.getByRole('menuitemradio', { name: 'Board' }).click();
	await text.waitFor({ state: 'detached' });
	await journal(page);
	await text.waitFor();
	assert.equal(await text.inputValue(), 'The tiles came today, all of them');
	await text.fill('The tiles came today');
	await page.locator('.jr-crumb__back').click();
	await reload(page);
	await journal(page);
	await page.locator('.journal .unfinished').getByRole('button', { name: 'Go on writing' }).click();
	assert.equal(await text.inputValue(), 'The tiles came today');
	await page.locator('.jr-editor').getByRole('button', { name: 'Save entry' }).click();
	await page.locator('.jr-entry--page').getByText('The tiles came today').waitFor();
	await page.locator('.jr-crumb__back').click();
	assert.equal(await page.locator('.journal .unfinished').count(), 0);
	ok('a day of the journal waits while another one is open, and after a reload');

	// The same day in two windows: the later one gets both texts to look at, and nothing is written over.
	const beside = watch(await app.tab(context, hana, { remember: true }));
	await journal(beside);
	for (const [tab, words] of [[page, 'The tiles came today\n\nGrey ones'], [beside, 'The tiles came today\n\nRain all day']]) {
		await tab.locator('.jr-entry').filter({ hasText: 'The tiles came today' }).locator('.jr-entry__edit').click();
		await tab.locator('.jr-text').fill(words);
	}
	await beside.locator('.jr-editor').getByRole('button', { name: 'Save changes' }).click();
	await beside.locator('.jr-entry--page').getByText('Rain all day').waitFor();
	await page.waitForTimeout(600);
	await page.locator('.jr-editor').getByRole('button', { name: 'Save changes' }).click();
	await page.getByText('Both texts are in here now', { exact: false }).waitFor();
	assert.equal(await text.inputValue(), 'The tiles came today\n\nRain all day\n\nGrey ones');
	await app.picture(page, 'drafts-9-two-texts');
	await page.locator('.jr-editor').getByRole('button', { name: 'Save changes' }).click();
	await page.locator('.jr-entry--page').getByText('Grey ones').waitFor();
	await beside.locator('.jr-entry--page').getByText('Grey ones').waitFor();
	// And when one of them was reloaded in between: what both already had is there once.
	for (const [tab, words] of [[page, 'The tiles came on Monday\n\nRain all day\n\nGrey ones'], [beside, 'The tiles came today\n\nRain all day\n\nGrey ones, and too few']]) {
		await tab.getByRole('button', { name: 'Edit entry' }).click();
		await tab.locator('.jr-text').fill(words);
	}
	await page.waitForTimeout(600);
	await reload(page);
	await beside.locator('.jr-editor').getByRole('button', { name: 'Save changes' }).click();
	await beside.locator('.jr-entry--page').getByText('and too few').waitFor();
	await journal(page);
	await page.locator('.journal .unfinished').getByRole('button', { name: 'Go on writing' }).click();
	assert.equal(await text.inputValue(), 'The tiles came on Monday\n\nRain all day\n\nGrey ones, and too few');
	await page.locator('.jr-editor').getByRole('button', { name: 'Save changes' }).click();
	await page.locator('.jr-entry--page').getByText('on Monday').waitFor();
	await beside.close();
	ok('a day written in two windows keeps both texts');

	// A guest's account ends with the visit: nothing typed goes onto the device, and the page says so.
	assert.equal((await api('/channels', { token: hana.token, body: { name: 'Ideas corner', channel_type: 'forum' } })).status, 200);
	assert.equal((await api('/admin/policies/auth_policy', { token: hana.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const visitor = (await api('/auth/guest', { body: { username: 'passer_by' } })).body;
	const visit = await app.device({ deviceScaleFactor: 1 });
	const guest = watch(await app.tab(visit, { id: visitor.user.id, name: visitor.user.username, token: visitor.accessToken, refresh: visitor.refreshToken, origin: app.server.origin }, { guest: true }));
	await project(guest);
	await view(guest, 'Workroom');
	await guest.locator('form.me input').fill('Only looking around');
	await guest.locator('form.me').getByText('Kept while Wabi is open').waitFor();
	await guest.waitForTimeout(600);
	assert.equal(await guest.evaluate(() => [localStorage, sessionStorage].flatMap((store) => Object.keys(store)).filter((key) => key.startsWith('wabi.draft.v1:')).length), 0);
	// The server takes no files from guests, so the forum offers them none.
	await guest.getByText('Ideas corner', { exact: true }).filter({ visible: true }).first().click();
	await guest.getByRole('button', { name: 'New thread', exact: true }).click();
	await guest.locator('.forum-composer-textarea').fill('Green tiles?');
	assert.equal(await guest.locator('.forum-attach-btn').count(), 0);
	await visit.close();
	ok('a guest leaves nothing on the device');

	assert.ok(await kept(page) > 0);
	assert.deepEqual(asked, [], 'the browser asked although everything is kept');
	const settings = await openSettings(page, 'Notifications');
	await settings.locator('.settings-signout').click();
	await question(page).getByRole('button', { name: 'Sign out' }).click();
	await page.locator('.login-container').waitFor();
	assert.equal(await kept(page), 0);
	ok('signing out erases it from the device');
	assert.deepEqual(errors, []);
	console.log('drafts stay: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
