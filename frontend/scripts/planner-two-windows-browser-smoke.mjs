// My Planner open twice: what is changed in one window while the other one writes is saved from both,
// the same task keeps the changes of both, and a store that refuses says so in the Tasks panel too.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const app = await startApp(chromium);
const ok = (what) => console.log(`ok  ${what}`);
const errors = [];
const stored = (page) => page.evaluate(async () => {
	const { capturePlannerSession } = await import('/src/lib/business/deviceStorage.ts');
	const { browserPlannerPersistence } = await import('/src/lib/business/persistence.ts');
	return (await browserPlannerPersistence.read(capturePlannerSession().session.scope)).data;
});
const savedHere = (page) => waitForState(page, async () => {
	const { session } = (await import('/src/lib/business/deviceStorage.ts')).capturePlannerSession();
	return !session.dirty && !session.error;
});

try {
	const hana = await app.api.register('hana');
	const context = await app.device({ deviceScaleFactor: 1 });
	const open = async () => {
		const page = await app.tab(context, hana, { remember: true });
		page.on('pageerror', (error) => errors.push(error.message));
		await openWorkspace(page, { view: 'planner', label: 'Planner' });
		await page.locator('.planner-account .planner-surface').waitFor();
		return page;
	};
	const one = await open();
	await one.evaluate(async () => {
		const { addTodo } = await import('/src/lib/business/store.ts');
		for (const title of ['Tiles', 'Paint']) addTodo({ title, status: 'todo', priority: 'medium', createdBy: 'fixture', signedBy: title === 'Tiles' ? 'Old Ben' : undefined });
	});
	await savedHere(one);
	const two = await open();
	const board = async (page) => {
		await page.getByRole('button', { name: /^View: / }).click();
		await page.getByRole('menuitemradio', { name: 'Board' }).click();
		await page.locator('.kanban-card-item').filter({ hasText: 'Paint' }).waitFor();
	};
	await board(one); await board(two);

	// Both have the same task open. Each changes something else about it, and one adds a task too.
	const card = (page, title) => page.locator('.kanban-card-item').filter({ hasText: title }).locator('.card-open');
	await card(one, 'Tiles').click();
	await card(two, 'Tiles').click();
	const save = (page) => page.locator('button[type="submit"][form="planner-task-form"]').click();
	await one.locator('#planner-task-title').fill('Tiles, grey');
	await two.locator('#planner-task-description').fill('Two boxes more than we need');
	await save(one);
	await savedHere(one);
	await save(two);
	await savedHere(two);
	let tiles = (await stored(two)).todos.find(({ title }) => title.startsWith('Tiles'));
	assert.equal(tiles.title, 'Tiles, grey');
	assert.equal(tiles.description, 'Two boxes more than we need');
	assert.equal(tiles.signedBy, 'Old Ben', 'an old signature stays');
	await card(two, 'Tiles, grey').waitFor();
	ok('one task changed in two windows keeps both changes, and its old signature');

	// Nothing stands still after that: both go on, at the same moment.
	await Promise.all([[one, 'Lamp'], [two, 'Door']].map(([page, title]) => page.evaluate(async (title) => {
		const { addTodo } = await import('/src/lib/business/store.ts');
		addTodo({ title, status: 'todo', priority: 'medium', createdBy: 'fixture' });
	}, title)));
	await savedHere(one); await savedHere(two);
	const titles = ['Door', 'Lamp', 'Paint', 'Tiles, grey'];
	assert.deepEqual((await stored(one)).todos.map(({ title }) => title).sort(), titles);
	for (const page of [one, two]) for (const title of titles) await card(page, title).waitFor();
	await app.picture(two, 'planner-two-windows');
	ok('both windows go on saving and show the same');

	// Both write into the same description, and one removes a task that is open in the other.
	await card(one, 'Lamp').click();
	await card(two, 'Lamp').click();
	await one.locator('#planner-task-description').fill('The brass one');
	await two.locator('#planner-task-description').fill('Ask about the cable');
	await save(one); await savedHere(one);
	await save(two); await savedHere(two);
	assert.equal((await stored(two)).todos.find(({ title }) => title === 'Lamp').description, 'The brass one\n\nAsk about the cable');
	await card(two, 'Door').click();
	await two.locator('#planner-task-description').fill('Sand it first');
	await one.evaluate(async () => {
		const { deleteTodo, todos } = await import('/src/lib/business/store.ts');
		let door;
		todos.subscribe((all) => { door = all.find(({ title }) => title === 'Door'); })();
		deleteTodo(door.id);
	});
	await savedHere(one);
	// The other window takes that over under the open form, as it does when something of its own still waited.
	await two.evaluate(async () => (await import('/src/lib/business/deviceStorage.ts')).latestPlanner());
	await card(two, 'Door').waitFor({ state: 'detached' });
	await save(two); await savedHere(two);
	assert.equal((await stored(two)).todos.find(({ title }) => title === 'Door').description, 'Sand it first');
	ok('a description keeps the words of both, and writing in a removed task brings it back');

	// A device that refuses: the Tasks panel says it, and trying again saves.
	await two.close();
	await one.evaluate(async () => (await import('/src/lib/business/plannerTasksPanel.ts')).openPlannerTasksPanel('all'));
	const panel = one.locator('.tp-body');
	await panel.waitFor();
	await one.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		window.storageWorks = () => { IDBObjectStore.prototype.put = put; };
		IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
	});
	await panel.getByRole('checkbox', { name: /Paint/ }).click();
	await one.getByText('You can export them from My Planner', { exact: false }).waitFor();
	await app.picture(one, 'planner-tasks-refused');
	await one.evaluate(() => window.storageWorks());
	await one.getByRole('button', { name: 'Retry save' }).last().click();
	await savedHere(one);
	assert.equal((await stored(one)).todos.find(({ title }) => title === 'Paint').status, 'done');
	ok('the Tasks panel says when nothing is saved, and trying again saves');
	// The fake above throws inside the database, which reports it beside the save that failed.
	assert.deepEqual(errors.filter((error) => error !== 'full'), []);
	console.log('planner in two windows: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
