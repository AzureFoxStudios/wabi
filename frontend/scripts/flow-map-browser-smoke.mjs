// Two people build the card flow map together, play it, see it pile up in "In progress", change one number
// and see it clear. Then somebody comes later, a phone, no movement, and only the keyboard.
// Needs a server that knows `flow:run`: WABI_SMOKE_SERVER_BINARY.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const board = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	const { elements, version } = boardStore.getSnapshotDocument();
	let state;
	boardStore.subscribe((now) => { state = now; })();
	return {
		version, unsaved: state.isDirty, steps: state.undoStack.length, chosen: [...state.selection],
		nodes: elements.filter(({ type }) => type === 'flow-node'), links: elements.filter(({ type }) => type === 'flow-link'),
		view: state.viewport
	};
});
const until = async (page, wanted, message, seconds = 10) => {
	for (let attempt = 0; attempt < seconds * 10; attempt++) {
		const now = await board(page);
		if (wanted(now)) return now;
		await page.waitForTimeout(100);
	}
	assert.fail(`${message}: ${JSON.stringify(await board(page))}`);
};
const spot = async (page, x, y) => {
	const box = await page.locator('.whiteboard-stage canvas').last().boundingBox();
	const { view } = await board(page);
	return [box.x + (x - view.x) * view.zoom, box.y + (y - view.y) * view.zoom];
};
const role = (page, name) => page.locator('.flow-role', { hasText: name }).click();
const field = (page, name) => page.locator('.flow-fields').getByLabel(name, { exact: true });
const place = async (page, kind, name, x, y) => {
	await role(page, kind);
	await page.mouse.click(...await spot(page, x, y));
	await field(page, 'Name').fill(name);
};
const pull = async (page, from, to) => {
	const { nodes } = await board(page);
	const [a, b] = [from, to].map((name) => nodes.find(({ label }) => label === name));
	// The round handle stands beside the sign.
	await page.mouse.move(...await spot(page, a.x + a.width / 2 + 52, a.y + a.height / 2));
	await page.mouse.down();
	await page.mouse.move(...await spot(page, b.x + 40, b.y + 30), { steps: 6 });
	await page.mouse.up();
};
const bar = (page) => page.locator('.flow-bar');
const press = (page, name) => bar(page).getByRole('button', { name, exact: true }).click();
const round = async (page) => Number((await bar(page).locator('.flow-bar__round').textContent()).replace(/\D+/g, ''));
const roundIs = async (page, wanted, message, seconds = 20) => {
	for (let attempt = 0; attempt < seconds * 10; attempt++) {
		if (wanted(await round(page))) return;
		await page.waitForTimeout(100);
	}
	assert.fail(`${message}: round ${await round(page)}`);
};
/** How much of about one colour (letters are thin) is drawn above the board: the red of "Piling up", the green of the first thing on its way. */
const drawn = (page, [r, g, b]) => page.evaluate(([r, g, b]) => {
	const canvas = [...document.querySelectorAll('.whiteboard-stage canvas')].at(-1);
	const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
	let found = 0;
	for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r) < 24 && Math.abs(data[i + 1] - g) < 24 && Math.abs(data[i + 2] - b) < 24 && data[i + 3] > 240) found++;
	return found;
}, [r, g, b]);
const RED = [185, 28, 28], DOT = [15, 118, 110];
const shows = async (page, color, wanted, message, seconds = 10) => {
	for (let attempt = 0; attempt < seconds * 20; attempt++) {
		if ((await drawn(page, color) > 20) === wanted) return;
		await page.waitForTimeout(50);
	}
	assert.fail(message);
};
const openBoard = async (page) => {
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
};

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1, viewport: { width: 1700, height: 900 } }), person)));
	for (const page of [ann, ben]) {
		await openBoard(page);
		await page.getByRole('button', { name: 'Flow map', exact: true }).click();
	}
	assert.equal(await bar(ann).count(), 0, 'nothing to play on an empty board');

	// Each does a part of it.
	await place(ann, 'Source', 'Ideas', 420, 130);
	await field(ann, 'Per round').fill('3');
	await place(ann, 'Store', 'To do', 740, 130);
	await until(ben, ({ nodes }) => nodes.some(({ label }) => label === 'To do'), 'the first two parts are there for the other');
	await place(ben, 'Store', 'In progress', 740, 380);
	await place(ben, 'Goal', 'Done', 420, 380);
	await until(ann, ({ nodes }) => nodes.some(({ label }) => label === 'Done'), 'and the other two come back');
	await pull(ann, 'Ideas', 'To do');
	assert.equal(await field(ann, 'Per round').inputValue(), '3', 'a link out of a source carries what it makes');
	await pull(ann, 'To do', 'In progress');
	await field(ann, 'Per round').fill('3');
	await until(ben, ({ links }) => links.length === 2, 'the links are there for the other');
	await pull(ben, 'In progress', 'Done');
	await field(ben, 'Per round').fill('2');
	await field(ben, 'What').fill('cards');
	for (const page of [ann, ben]) await until(page, ({ links, unsaved }) => !unsaved && links.map(({ amount }) => amount).sort().join() === '2,3,3', 'the map is saved');
	await app.picture(ann, 'flow-built');

	// A link follows its part, for both.
	const { nodes } = await board(ben);
	const done = nodes.find(({ label }) => label === 'Done');
	await ben.mouse.move(...await spot(ben, done.x + 60, done.y + 20));
	await ben.mouse.down();
	await ben.mouse.move(...await spot(ben, done.x + 60, done.y + 80), { steps: 6 });
	await ben.mouse.up();
	await until(ann, ({ nodes }) => nodes.find(({ label }) => label === 'Done').y > done.y + 40, 'the moved part');
	for (const page of [ann, ben]) await until(page, ({ unsaved }) => !unsaved, 'saved');
	await app.picture(ann, 'flow-moved');

	// Playing changes nothing on the board, and both see the same.
	const [before, steps] = [await board(ann), (await board(ben)).steps];
	await press(ann, 'Play');
	await shows(ben, DOT, true, 'dots travel for the other');
	await app.picture(ben, 'flow-dots');
	await ben.getByText('owner_fixture is playing').waitFor();
	await shows(ann, RED, true, 'it piles up', 30);
	await shows(ben, RED, true, 'for the other too');
	await app.picture(ben, 'flow-piling');
	assert.ok(Math.abs(await round(ann) - await round(ben)) <= 1, 'the same round');
	const during = await board(ann);
	assert.deepEqual([during.version, during.unsaved, during.steps, (await board(ben)).steps], [before.version, false, before.steps, steps], 'a run is no change of the board');

	// One number, changed by the one who does not run it.
	await ben.mouse.click(...await spot(ben, 580, 410));
	await field(ben, 'Per round').fill('3');
	await shows(ann, RED, false, 'one number, and it is clear');
	await shows(ben, RED, false, 'for both');
	await app.picture(ann, 'flow-clear');

	// Whoever pressed last has it.
	await press(ben, 'Pause');
	await bar(ann).getByRole('button', { name: 'Play', exact: true }).waitFor();
	// A round that was on its way still arrives (FLOW_TRAVEL_MS).
	await ann.waitForTimeout(1500);
	const stood = await round(ben);
	await ann.waitForTimeout(3000);
	assert.deepEqual([await round(ann), await round(ben)], [stood, stood], 'it stands still for both');
	await press(ann, 'One round');
	for (const page of [ann, ben]) await roundIs(page, (n) => n === stood + 1, 'one round');

	// Somebody who opens the board later gets the run as it is.
	await ben.reload();
	await openBoard(ben);
	await roundIs(ben, (n) => n === stood + 1, 'after opening the app again');
	await press(ben, 'Reset');
	for (const page of [ann, ben]) await roundIs(page, (n) => n === 0, 'the start for both');
	assert.equal((await board(ann)).nodes.length, 4);

	// Whoever runs it and goes away leaves it standing.
	await press(ben, 'Play');
	await roundIs(ann, (n) => n >= 2, 'it runs again');
	await openWorkspace(ben, WORKSPACES.chat);
	await bar(ann).getByRole('button', { name: 'Play', exact: true }).waitFor();
	await press(ann, 'Reset');

	// Deleting a part takes its links along, in one step.
	await ann.keyboard.press('Escape');
	await ann.mouse.click(...await spot(ann, 740, 380));
	await ann.keyboard.press('Delete');
	await until(ann, ({ nodes, links }) => nodes.length === 3 && links.length === 1, 'the part and its links are gone');
	await ann.keyboard.press('Control+z');
	await until(ann, ({ nodes, links }) => nodes.length === 4 && links.length === 3, 'and back in one step');

	// Only the keyboard: add two parts, join them, play a round.
	await ann.keyboard.press('Control+a');
	await ann.keyboard.press('Delete');
	await until(ann, ({ nodes, links }) => !nodes.length && !links.length, 'an empty board');
	await ann.getByRole('button', { name: 'Flow map', exact: true }).focus();
	await ann.keyboard.press('Enter');
	const radio = ann.locator('.flow-role input').first();
	await radio.focus();
	await ann.keyboard.press('Space');
	const add = ann.locator('.flow').getByRole('button', { name: 'Add', exact: true });
	await add.focus();
	await ann.keyboard.press('Enter');
	await until(ann, ({ nodes }) => nodes.length === 1, 'a source from the keyboard');
	await radio.focus();
	await ann.keyboard.press('ArrowLeft');
	await add.focus();
	await ann.keyboard.press('Enter');
	const two = await until(ann, ({ nodes }) => nodes.length === 2, 'and a goal beside it');
	assert.deepEqual(two.nodes.map(({ role }) => role), ['source', 'goal']);
	await ann.getByRole('button', { name: 'On the board' }).focus();
	await ann.keyboard.press('Enter');
	await ann.getByRole('menuitemradio', { name: 'Source' }).press('Enter');
	await ann.getByRole('button', { name: 'Link to' }).focus();
	await ann.keyboard.press('Enter');
	await ann.getByRole('menuitemradio', { name: 'Goal' }).press('Enter');
	await until(ann, ({ links }) => links.length === 1, 'joined from the keyboard');
	await bar(ann).getByRole('button', { name: 'One round' }).focus();
	await ann.keyboard.press('Enter');
	await roundIs(ann, (n) => n === 1, 'a round from the keyboard');
	await app.picture(ann, 'flow-keyboard');

	// The ready-made maps.
	await ann.keyboard.press('Escape');
	for (const [index, name] of ['Card flow', 'AI usage', 'New members', 'Game loop'].entries()) {
		await ann.keyboard.press('Control+a');
		await ann.keyboard.press('Delete');
		await ann.getByRole('button', { name: 'Flow map', exact: true }).click();
		const starters = ann.locator('.flow-starters');
		if (!(await starters.evaluate((el) => el.open))) await starters.locator('summary').click();
		await starters.getByRole('button', { name, exact: true }).click();
		await until(ann, ({ nodes }) => nodes.length >= 4, name);
		await roundIs(ann, (n) => n === 0, 'nothing is left of the map before');
		await app.picture(ann, `flow-starter-${index}`);
	}

	// A phone, for somebody who wants no movement.
	const phone = await app.tab(await app.device({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true, reducedMotion: 'reduce' }), people[1]);
	await openBoard(phone);
	await until(phone, ({ nodes }) => nodes.length === 7, 'the map on the phone');
	await app.picture(phone, 'flow-phone');
	await phone.locator('.wb-rail').getByRole('button', { name: 'Flow map', exact: true }).tap();
	await phone.locator('.wb-rail').getByRole('button', { name: 'Tool options' }).tap();
	await app.picture(phone, 'flow-phone-options');
	await phone.locator('.wb-rail').getByRole('button', { name: 'Tool options' }).tap();
	await press(phone, 'Play');
	await roundIs(phone, (n) => n >= 3, 'rounds on the phone');
	let moving = 0;
	for (let look = 0; look < 40; look++) {
		moving = Math.max(moving, await drawn(phone, DOT));
		await phone.waitForTimeout(50);
	}
	assert.equal(moving, 0, 'numbers change, dots do not travel');
	await app.picture(phone, 'flow-phone-playing');
	const rail = await phone.locator('.wb-rail').evaluate((el) => [el.scrollWidth, el.clientWidth]);
	await press(phone, 'Show the map');
	await phone.waitForTimeout(200);
	await app.picture(phone, 'flow-phone-shown');
	const { view } = await board(phone);
	assert.ok((await board(phone)).nodes.every(({ x, width }) => x >= view.x && x + width <= view.x + 390 / view.zoom), 'the whole map is in view');
	assert.ok(rail[0] <= rail[1] + 1, `every tool is in reach on a phone: ${rail}`);
	await press(phone, 'Pause');

	// Who may only look sees it run, and has nothing to press.
	await ann.evaluate(async () => {
		const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
		boardStore.setWhiteboardPolicy({ ...boardStore.getSnapshotDocument().policy, drawRole: 'owner' });
	});
	await phone.locator('.wb-notice').waitFor();
	await press(ann, 'Play');
	const from = await round(phone);
	await roundIs(phone, (n) => n > from + 1, 'whoever only looks sees the rounds');
	assert.equal(await bar(phone).getByRole('button', { name: /Play|Pause|One round|Reset/ }).count(), 0);
	await app.picture(phone, 'flow-view-only');

	// The picture of the board has the map as it starts, not as it stands.
	await ann.locator('[data-wb-action=files]').click();
	const [file] = await Promise.all([ann.waitForEvent('download'), ann.getByRole('menuitem', { name: /Picture of the board/ }).click()]);
	if (process.env.WABI_SMOKE_SCREENSHOTS) await file.saveAs(`${process.env.WABI_SMOKE_SCREENSHOTS}/flow-export.png`);
	console.log('PASS flow map');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
