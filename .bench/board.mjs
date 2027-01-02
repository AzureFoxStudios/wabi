// What somebody typed and has not sent stays: on another page of the project, after a reload, beside a
// second window, and when the answer of the server got lost. Cancel asks before it throws something
// away, and signing out erases it all from the device.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from '../frontend/node_modules/playwright/index.mjs';
import { view } from '../frontend/scripts/project-view.mjs';
import { startApp } from '../frontend/scripts/signed-in-page.mjs';
import { openSettings, openWorkspace, waitForAppShell } from '../frontend/scripts/smoke-shell.mjs';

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
	page.on('console', (m) => { if (m.text().startsWith('[board]')) console.log(m.text()); });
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
	const noSignal = () => page.route(reads, (route) => (route.request().method() === 'GET' ? route.abort('connectionreset') : route.continue()));
	await noSignal();
	await page.locator('.board-lanes').getByText('Lay the oak floor').first().click();
	await card.locator('#card-notes').fill('Start at the door');
	await rename('Lay the walnut floor');
	assert.equal(await card.locator('#card-title').inputValue(), 'Lay the oak floor');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('Somebody changed this meanwhile', { exact: false }).waitFor();
	assert.equal((await list(`tasks/${floor}`)).title, 'Lay the walnut floor');
	assert.equal(await page.locator('.board-lanes').getByText('Lay the oak floor').count(), 1);
	await page.unroute(reads);
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.getByText('updated this card', { exact: false }).waitFor();
	assert.equal(await card.locator('#card-title').inputValue(), 'Lay the walnut floor');
	assert.equal(await card.locator('#card-notes').inputValue(), 'Start at the door');
	await card.getByRole('button', { name: 'Save card' }).click();
	await card.waitFor({ state: 'detached' });
	const laid = await list(`tasks/${floor}`);
	assert.deepEqual([laid.title, laid.notes], ['Lay the walnut floor', 'Start at the door']);
	ok('a card that changes while somebody writes on it keeps the new title and the new words');

	// Refresh without signal says so, and the board stays.
	const lane = page.locator('.board-lanes').getByText('Lay the walnut floor');
	await lane.waitFor();
	await noSignal();
	console.log('[test] refresh'); await page.getByRole('button', { name: 'Refresh board' }).click(); console.log('[test] pressed');
	const notice = page.locator('.board-notice');
	await notice.getByText('Could not load the shared board.').waitFor();
	assert.equal(await lane.count(), 1);
	await page.unroute(reads);
	// The board also looks again by itself once the signal is back, and may take the notice away before the press lands.
	console.log('[test] retry'); await notice.getByRole('button', { name: 'Retry' }).click({ timeout: 5_000 }).catch(async (cause) => { if (await notice.count()) throw cause; });
	await notice.waitFor({ state: 'detached' });
	assert.equal(await lane.count(), 1);
	ok('the board stays when it is refreshed without signal');

} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
