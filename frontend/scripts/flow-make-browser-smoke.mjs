// Flow maps are written with a live picture beside them, put into a message, a forum post, a wiki page
// and a note, and sent off a whiteboard into any channel. The app of this folder in a real browser, on
// an empty server.
//
//   node scripts/flow-make-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const failed = [];
const errors = [];
let page;
const part = async (what, run) => {
	const start = Date.now();
	try { await run(); console.log(`ok  ${what} (${Math.round((Date.now() - start) / 1000)} s)`); } catch (error) {
		failed.push(what);
		console.log(`not ok  ${what}\n${error.stack}`);
		await app.picture(page, `make-failed-${failed.length}`).catch(() => {});
		await page.reload();
		await page.waitForTimeout(3000);
	}
};
const ask = async (path, options) => {
	const { status, body } = await app.api(path, options);
	assert.ok(status < 300, `${path}: ${status} ${JSON.stringify(body)}`);
	return body;
};
const [owner, friend] = [await app.api.register('gardener'), await app.api.register('beekeeper')];
const idOf = (made) => made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const room = async (name, channel_type) => idOf(await ask('/channels', { token: owner.token, body: { name, channel_type } }));
const rooms = { chat: await room('garden', 'text'), news: await room('news', 'announcement'), forum: await room('almanac', 'forum'), wiki: await room('handbook', 'wiki'), pictures: await room('pictures', 'gallery') };

const watch = (page) => page.on('pageerror', (error) => errors.push(error.message));
const go = (id) => page.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), id);
const maker = () => page.locator('.flow-maker');
const picker = () => page.getByRole('dialog', { name: 'Send to a channel' });
const text = () => maker().getByRole('textbox', { name: 'The map as text' });
const shown = (where, name) => where.locator('.flow', { hasText: name }).first().waitFor();
const pick = async (name) => {
	await picker().locator('.row', { hasText: name }).click();
	await picker().getByRole('button', { name: 'Send', exact: true }).click();
};
const writeMessage = async () => {
	await page.locator('.composer').getByRole('button', { name: 'Attach' }).click();
	await page.getByRole('menuitem', { name: 'Flow map' }).click();
	await maker().waitFor();
};
/** A board belongs to its room: always the one of the garden. */
const openFlowPanel = async () => {
	await go(rooms.chat);
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
	if (!(await page.locator('.flow-roles').count())) await page.getByRole('button', { name: 'Flow map', exact: true }).click();
};
const sendTheBoard = async () => {
	await page.locator('.flow').getByRole('button', { name: 'Send to a channel' }).click();
	await picker().locator('.flow--card').waitFor();
};

try {
	page = await app.tab(await app.device({ deviceScaleFactor: 1, viewport: { width: 1400, height: 900 } }), owner);
	watch(page);
	await skipOwnerSetup(page);

	await part('a message: starts with a map that runs, names a wrong line, adds a part, goes into the box and out', async () => {
		await go(rooms.chat);
		await writeMessage();
		await shown(maker().locator('.see'), 'The rain barrel');
		await page.waitForTimeout(1500);
		await app.picture(page, 'make-start');
		await maker().getByRole('button', { name: 'Noodle stall' }).click();
		await shown(maker().locator('.see'), 'The noodle stall');
		await page.waitForTimeout(1500);
		await app.picture(page, 'make-stall');
		// Whoever stopped it to look at something can go on writing.
		await maker().locator('.see .playbar button').first().click();
		const clock = () => maker().locator('.see .playbar').innerText();
		await maker().locator('.see').getByRole('button', { name: 'Try other numbers' }).click();
		const dial = maker().locator('.see .dial input').first();
		await dial.focus();
		await page.keyboard.press('Home');
		const turned = await dial.inputValue(), still = await clock();
		const before = await text().inputValue();
		await text().fill(`${before}# a remark\n`);
		await page.waitForTimeout(1500);
		assert.equal(await clock(), still, 'it still stands still');
		assert.equal(await dial.inputValue(), turned, 'at the number that was tried');
		const line = before.match(/^dial .*$/m)[0];
		await text().fill(before.replace(line, line.replace(/: (\d+)/, (_all, n) => `: ${Number(n) + 5}`)));
		await waitForState(page, (turned) => document.querySelector('.flow-maker .see .dial input')?.value !== turned, turned);
		await text().fill('title: Bee hotel\nBees -> Hotel: 2 bees\nthis is no line\nHotel -> Garden');
		await shown(maker().locator('.see'), 'Bee hotel');
		await maker().getByRole('button', { name: /Line 3/ }).click();
		assert.equal(await text().evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), 'this is no line');
		await page.keyboard.press('Backspace');
		await maker().getByRole('button', { name: 'Store', exact: true }).click();
		await page.keyboard.type('Honey');
		await maker().locator('.see').getByText('Honey').waitFor();
		assert.match(await text().inputValue(), /store Honey: limit 10\nHotel -> Honey\n/, 'the way to it has the new name too');
		await app.picture(page, 'make-own');
		assert.match(await text().inputValue(), /store Honey: limit 10/);
		// Another map to look at, and one's own is still there.
		await maker().getByRole('button', { name: 'Barbarian' }).click();
		await shown(maker().locator('.see'), 'Barbarian');
		await maker().getByRole('button', { name: 'Mine' }).click();
		assert.match(await text().inputValue(), /^title: Bee hotel/);
		await text().fill('title: Bee hotel\nBees -> Hotel: 2 bees\nstore Hotel: limit 9\nHotel -> Garden');
		await maker().getByRole('button', { name: 'Put it in' }).click();
		await maker().waitFor({ state: 'detached' });
		const box = page.locator('.composer__input');
		assert.match(await box.inputValue(), /^```flow\ntitle: Bee hotel[\s\S]*```$/);
		// The one that is in the box already is changed, not doubled.
		await writeMessage();
		assert.match(await text().inputValue(), /^title: Bee hotel/);
		await text().fill('title: Bee house\nBees -> Hotel: 2 bees\nstore Hotel: limit 9\nHotel -> Garden');
		await maker().getByRole('button', { name: 'Put it in' }).click();
		await maker().waitFor({ state: 'detached' });
		assert.equal((await box.inputValue()).split('```flow').length, 2);
		await box.press('Enter');
		await shown(page.locator('.chat-container'), 'Bee house');
	});
	await part('closing asks before it throws a map away, and a pasted block loses its fence', async () => {
		await writeMessage();
		await page.keyboard.press('Escape');
		await maker().waitFor({ state: 'detached' });
		await writeMessage();
		await text().fill('```flow\ntitle: Tea\nPot -> Cup: 3 tea\n```');
		assert.equal(await text().inputValue(), 'title: Tea\nPot -> Cup: 3 tea\n');
		await page.keyboard.press('Escape');
		const question = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Throw this map away?' })).first();
		await question.getByRole('button', { name: 'Keep writing' }).click();
		assert.match(await text().inputValue(), /^title: Tea/);
		await maker().getByRole('button', { name: 'Close' }).click();
		await question.getByRole('button', { name: 'Throw it away' }).click();
		await maker().waitFor({ state: 'detached' });
	});
	await part('a copy of somebody\'s map, changed and sent on', async () => {
		await page.locator('.chat-container').getByRole('button', { name: 'Change a copy' }).first().click();
		await maker().waitFor();
		assert.match(await text().inputValue(), /^title: Bee house/);
		await text().fill((await text().inputValue()).replace('Bee house', 'Bee palace'));
		await maker().getByRole('button', { name: 'Send to a channel' }).click();
		await picker().locator('.flow--card').waitFor();
		assert.equal(await picker().locator('.row', { hasText: 'pictures' }).count(), 0, 'nothing for a gallery');
		await app.picture(page, 'make-send');
		// Enter in a number of the preview is that number, not Send.
		await picker().locator('.row', { hasText: 'garden' }).click();
		const hotel = await picker().locator('.preview').getByText('Hotel', { exact: true }).first().boundingBox();
		await page.mouse.click(hotel.x + hotel.width / 2, hotel.y + hotel.height / 2);
		const numbers = picker().locator('.preview input[type=number], .preview input[inputmode]');
		if (await numbers.count()) {
			await numbers.first().fill('4');
			await numbers.first().press('Enter');
			await page.waitForTimeout(400);
		} else console.log('no number to type in the preview');
		assert.ok(await picker().isVisible(), 'still open');
		await pick('news');
		await maker().waitFor({ state: 'detached' });
		await page.getByRole('button', { name: 'Go there' }).click();
		await shown(page.locator('.chat-container'), 'Bee palace');
	});
	await part('a forum post', async () => {
		await go(rooms.forum);
		await page.getByRole('button', { name: /New (thread|post)/ }).first().click();
		const form = page.locator('form', { has: page.locator('.forum-new-thread-title') }).first();
		await form.locator('.forum-new-thread-title').fill('How does the bar fill?');
		await form.locator('.forum-composer-textarea').fill('I made a map:');
		await form.getByRole('button', { name: 'Flow map' }).click();
		await maker().getByRole('button', { name: 'Barbarian' }).click();
		await maker().getByRole('button', { name: 'Put it in' }).click();
		await maker().waitFor({ state: 'detached' });
		assert.match(await form.locator('.forum-composer-textarea').inputValue(), /^I made a map:\n\n```flow\ntitle: Barbarian/);
		await form.getByRole('radio', { name: 'Preview' }).click();
		await shown(form, 'Barbarian');
		await app.picture(page, 'make-forum');
		await form.getByRole('button', { name: /^Post/ }).last().click();
		await shown(page.locator('.forum-rich-body'), 'Barbarian');
	});
	await part('a whiteboard: the map goes into a room, the forum and the wiki as it stands there', async () => {
		await openFlowPanel();
		await page.locator('.flow-starters summary').click();
		await page.locator('.flow-starters').getByRole('button', { name: 'Game loop' }).click();
		await page.locator('.flow').getByRole('button', { name: 'Send to a channel' }).waitFor();
		await sendTheBoard();
		await picker().getByRole('textbox', { name: 'Name of the map' }).fill('Wood to gold');
		await page.waitForTimeout(1200);
		await app.picture(page, 'make-board');
		await pick('garden');
		await page.getByRole('button', { name: 'Go there' }).click();
		await shown(page.locator('.chat-container'), 'Wood to gold');
		await page.waitForTimeout(1500);
		await app.picture(page, 'make-board-sent');
		for (const name of ['almanac', 'handbook']) {
			await openFlowPanel();
			await sendTheBoard();
			await picker().getByRole('textbox', { name: 'Name of the map' }).fill('Wood to gold');
			await pick(name);
			await picker().waitFor({ state: 'detached' });
		}
		const { threads } = await ask(`/forum/${rooms.forum}/threads`, { token: owner.token, method: 'GET' });
		assert.ok(threads.some((one) => one.title === 'Wood to gold' && one.body.includes('source Forest')), 'a post of its own');
	});
	await part('the wiki page with that map gets the new one only when somebody says so, and keeps its words', async () => {
		const pages = async () => (await ask(`/wiki/${rooms.wiki}/pages`, { token: owner.token, method: 'GET' })).pages.filter((one) => one.title === 'Wood to gold');
		const [first] = await pages();
		const id = first.pageId ?? first.page_id;
		await ask(`/wiki/${rooms.wiki}/pages/${id}`, { token: owner.token, method: 'PUT', body: { expectedUpdatedAtMicros: Number(first.updatedAtMicros), title: first.title, body: `Words before.\n\n${first.body}\n\nWords after.` } });
		await openFlowPanel();
		// Something is different on the board now.
		await page.locator('.flow').getByRole('button', { name: 'On the board' }).click();
		await page.getByRole('menuitemradio', { name: 'Forest', exact: true }).click();
		await page.locator('.flow-fields').getByLabel('Per round', { exact: true }).fill('7');
		await sendTheBoard();
		await picker().getByRole('textbox', { name: 'Name of the map' }).fill('Wood to gold');
		await picker().getByPlaceholder('Add a few words').fill('Seven a round now.');
		await pick('handbook');
		const question = page.getByRole('dialog', { name: "It's there already" });
		await question.waitFor();
		// Going back loses neither the words nor the channel.
		await page.keyboard.press('Escape');
		await question.waitFor({ state: 'detached' });
		assert.equal(await picker().getByPlaceholder('Add a few words').inputValue(), 'Seven a round now.');
		await picker().getByRole('button', { name: 'Send', exact: true }).click();
		await question.waitFor();
		await app.picture(page, 'make-replace');
		assert.ok(!(await pages())[0].body.includes('source Forest: 7'), 'nothing changed yet');
		await question.getByRole('button', { name: 'Replace it' }).click();
		await question.waitFor({ state: 'detached' });
		await page.getByRole('button', { name: 'Go there' }).waitFor();
		const now = await pages();
		assert.equal(now.length, 1);
		assert.match(now[0].body, /^Words before\.\n\n[\s\S]*```flow\n[\s\S]*source Forest: 7[\s\S]*```\n\nWords after\.$/);
		assert.ok(now[0].body.includes('Seven a round now.'));
	});
	await part('a wiki page that is being written', async () => {
		await go(rooms.wiki);
		await page.locator('.wiki-prose, .wiki-page').first().waitFor();
		await page.getByRole('button', { name: /^Edit/ }).first().click();
		const paper = page.getByRole('textbox', { name: 'Page text' });
		await paper.click();
		await page.keyboard.press('Control+End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('/');
		await page.getByRole('menuitem', { name: 'Flow map…' }).click();
		await maker().getByRole('button', { name: 'Club money' }).click();
		await maker().getByRole('button', { name: 'Put it in' }).click();
		await maker().waitFor({ state: 'detached' });
		await page.getByRole('radio', { name: 'Preview' }).or(page.getByRole('button', { name: 'Preview', exact: true })).first().click();
		await shown(page.locator('.wiki-prose, .wiki-preview').last(), 'cash box');
		await app.picture(page, 'make-wiki');
	});
	await part('a note', async () => {
		await openWorkspace(page, { view: 'notes', label: 'Notes' });
		const center = page.locator('.chat-surface .notes-workspace');
		await center.waitFor();
		await page.locator('.stage-bar').getByRole('button', { name: 'New note', exact: true }).click();
		await center.getByRole('textbox', { name: 'Note text', exact: true }).click();
		await page.keyboard.type('/');
		await page.getByRole('menuitem', { name: 'Flow map…' }).click();
		await maker().getByRole('button', { name: 'Put it in' }).click();
		await maker().waitFor({ state: 'detached' });
		await center.getByRole('button', { name: /Read|Reading/ }).first().click();
		await shown(center.locator('.note-read'), 'The rain barrel');
	});

	await page.context().close();
	page = await app.tab(await app.device({ deviceScaleFactor: 1 }), friend);
	watch(page);
	await part('somebody who may not post news is not offered to', async () => {
		await go(rooms.chat);
		await writeMessage();
		await maker().getByRole('button', { name: 'Send to a channel' }).click();
		await picker().locator('.row', { hasText: 'garden' }).waitFor();
		assert.equal(await picker().locator('.row', { hasText: 'news' }).count(), 0);
	});

	await page.context().close();
	page = await app.tab(await app.device({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }), friend);
	watch(page);
	await part('phone: write, look, send', async () => {
		await go(rooms.chat);
		await writeMessage();
		await page.waitForTimeout(700);
		await app.picture(page, 'phone-make');
		await maker().getByRole('radio', { name: 'How it looks' }).click();
		await shown(maker().locator('.see'), 'The rain barrel');
		await page.waitForTimeout(1200);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
		await app.picture(page, 'phone-make-see');
		await maker().getByRole('button', { name: 'Send to a channel' }).click();
		await picker().locator('.flow--card').waitFor();
		await page.waitForTimeout(1200);
		await app.picture(page, 'phone-send');
		await pick('garden');
		await maker().waitFor({ state: 'detached' });
	});

	assert.deepEqual(errors, [], 'no errors in the page');
	assert.deepEqual(failed, [], 'every part passes');
} finally {
	await app.stop();
}
process.exit(0);
