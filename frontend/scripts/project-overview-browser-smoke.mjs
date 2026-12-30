// What a project tells you to do next. The overview never offers a card that somebody else holds, says why when
// nothing can start, and shows who picked a card up in full. Catch up says so when nothing changed, uses the whole
// width when one side is empty and opens "In progress" when a card there is yours. Dates and the names of the
// lanes follow the language of Wabi, not that of the browser, and change with it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { view } from './project-view.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const errors = [];
try {
	const mina = await app.api.register('Mina'), otto = await app.api.register('Otto-Sebastian');
	const channel = await app.api('/channels', { token: mina.token, body: { name: 'Market stall', channel_type: 'planning' } });
	assert.equal(channel.status, 200, JSON.stringify(channel.body));
	const room = channel.body.channelId ?? channel.body.channel_id ?? channel.body.id ?? channel.body.channel?.id;
	assert.equal((await app.api(`/channels/${room}/join`, { token: otto.token, body: {} })).status, 200);
	const send = async (path, body, { who = mina, method } = {}) => {
		const answer = await app.api(`/projects/${room}/tasks${path}`, { token: who.token, body, method });
		assert.equal(answer.status, 200, `${path}: ${JSON.stringify(answer.body)}`);
		return answer.body;
	};
	const card = (title, more = {}) => send('', { operationId: randomUUID(), title, status: 'todo', priority: 'medium', ...more });
	const claim = (row, who) => send(`/${row.taskId}/claim`, { expectedRevision: row.revision }, { who });

	await card('Order paper bags', { blockedReason: 'The shop is closed' });
	const sign = await claim(await card('Paint the sign for the front of the stall'), otto);

	const context = await app.device({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce', locale: 'en-US' });
	const open = async (tab, name) => {
		await tab.locator('.channel-sidebar-container').getByText(name, { exact: true }).filter({ visible: true }).first().click();
		await tab.locator('.project-tabs').waitFor();
	};
	const page = await app.tab(context, mina);
	page.on('pageerror', (error) => errors.push(error.message));
	await open(page, 'Market stall');
	const map = page.locator('.project-map'), part = (name) => map.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
	await part('Next step').getByText('Nothing to start right now. Every card in To do and In progress is taken, blocked or waiting.').waitFor();
	const news = part('Changed recently').locator('.what').filter({ hasText: 'picked up by Otto-Sebastian' });
	await news.waitFor();
	assert(await news.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const words = range.getBoundingClientRect(), row = node.parentElement.getBoundingClientRect();
		return words.right <= row.right + 1 && words.bottom <= row.bottom + 1;
	}), 'who picked the card up is cut off');
	await app.picture(page, 'overview-nothing-free');

	// Of equal cards the one that has waited longest; then the urgent one; then your own.
	const step = (name) => part('Next step').getByRole('button', { name, exact: true }).waitFor();
	await card('Print the price list', { dueDateMillis: null });
	await card('Borrow a cash box');
	await step('Print the price list');
	await card('Ask for the permit', { priority: 'urgent', dueDateMillis: Date.now() + 40 * 86_400_000 });
	await step('Ask for the permit');
	// A card is due the whole of its day, whatever the hour: it is late from the next day on.
	const day = (days) => { const at = new Date(); at.setHours(0, 0, 0, 0); at.setDate(at.getDate() + days); return at.getTime(); };
	const today = await card('Pay the deposit', { priority: 'low', dueDateMillis: day(0) });
	const yesterday = await card('Collect the keys', { priority: 'low', dueDateMillis: day(-1) });
	await part('Needs attention').getByText('Collect the keys').waitFor();
	assert.equal(await part('Needs attention').getByText('Pay the deposit').count(), 0, 'a card is late on its own day');
	for (const row of [today, yesterday]) await send(`/${row.taskId}`, { expectedRevision: row.revision, title: row.title, description: '', status: 'done', priority: 'low' }, { method: 'PUT' });
	const lights = await card('Hang the lights', { priority: 'low', assigneeUserId: mina.id });
	await step('Hang the lights');
	await app.picture(page, 'overview-next-step');

	// Catch up: nothing of hers is in progress yet, so the list stays folded; then it opens.
	const catchUp = page.locator('.briefing'), doing = catchUp.locator('details');
	await view(page, 'Catch up');
	await doing.waitFor();
	assert.equal(await doing.evaluate((node) => node.open), false);
	// Opened by hand it stays open, and folded by hand it stays folded, while the page refreshes itself.
	const fold = async (open, title) => {
		await doing.locator('summary').click();
		await card(title, { status: 'ideas' });
		await catchUp.locator('.event').getByText(title).waitFor();
		assert.equal(await doing.evaluate((node) => node.open), open, `"In progress" does not stay ${open ? 'open' : 'folded'}`);
	};
	await fold(true, 'Free balloons');
	await claim(lights, mina);
	await view(page, 'Board');
	await view(page, 'Catch up');
	await doing.getByText('Hang the lights').waitFor();
	assert.equal(await doing.locator('.row').first().locator('.name').innerText(), 'yoursHang the lights');
	await app.picture(page, 'catch-up');
	await fold(false, 'A raffle');

	// A quiet day: she has just looked, and since then nothing moved.
	const quiet = async (tab) => {
		await view(tab, 'Board');
		await tab.evaluate((key) => { const now = Date.now(); localStorage.setItem(key, JSON.stringify({ from: now, seen: now })); }, `wabi.projectLook.v1.${JSON.stringify([app.server.origin, mina.id, room])}`);
		await view(tab, 'Catch up');
		await tab.locator('.briefing section').filter({ has: tab.getByRole('heading', { name: 'What changed', exact: true }) }).getByText('No changes in this period.').waitFor();
		await tab.waitForTimeout(250);
	};
	const beside = page.locator('[data-panel-id][aria-pressed="true"]').first();
	if (await beside.isVisible()) await beside.click();
	await quiet(page);
	const wide = await catchUp.evaluate((node) => {
		const width = (part) => node.querySelector(part).getBoundingClientRect().width;
		return { all: width('.columns'), ready: width('section[aria-labelledby="catch-ready"]'), changed: width('section[aria-labelledby="catch-changed"]') };
	});
	assert(wide.ready === wide.all && wide.changed === wide.all, JSON.stringify(wide));
	await app.picture(page, 'catch-up-quiet');

	// Another language, without loading the page again.
	const lanes = page.locator('.board-lanes');
	await view(page, 'Board');
	await lanes.getByText('To do', { exact: true }).first().waitFor();
	await app.setLanguage(page, 'th');
	await lanes.getByText('ต้องทำ', { exact: true }).first().waitFor();
	assert.equal(await lanes.getByText('To do', { exact: true }).count(), 0);
	assert.match(await map.getByText('Ask for the permit').first().innerText(), /permit/);
	await send(`/${sign.taskId}`, { expectedRevision: sign.revision, title: sign.title, description: '', status: 'in_progress', priority: 'medium', assigneeUserId: otto.id, dueDateMillis: Date.now() - 40 * 86_400_000 }, { method: 'PUT' });
	const late = map.locator('.map-row small').filter({ hasText: 'เลยกำหนด' });
	await late.waitFor();
	assert.doesNotMatch(await late.innerText(), /[A-Za-z]/);
	await app.picture(page, 'overview-th');
	await page.locator('.project-tabs button').nth(2).click();
	await catchUp.locator('section[aria-labelledby="catch-ready"]').waitFor();
	assert.doesNotMatch(await catchUp.locator('.columns .meta, .columns h4').allInnerTexts().then((all) => all.join(' ')), /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|AM|PM)\b/);
	await app.picture(page, 'catch-up-th');
	await context.close();

	const phone = await app.device({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
	const small = await app.tab(phone, mina);
	small.on('pageerror', (error) => errors.push(`phone: ${error.message}`));
	await small.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true }).tap();
	await open(small, 'Market stall');
	await app.picture(small, 'overview-390');
	await quiet(small);
	assert(await small.locator('.briefing').evaluate((node) => node.scrollWidth - node.clientWidth) <= 1, 'Catch up is wider than the phone');
	await app.picture(small, 'catch-up-390-quiet');
	assert.deepEqual(errors, []);
	console.log('ok  the next step is one you can take, a quiet day says so, and dates and lanes speak the language of Wabi');
} catch (error) { await app.failed(); throw error; } finally { await app.stop(); }
