// What somebody puts on a layer stays there and can be seen: on a board with as many layers as it takes, and on a
// layer that is made for painting.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const MOST = 32;

const openBoard = async (page) => {
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
};
/** The panel with the layers, opened with the plus on the right. */
const openLayers = async (page) => {
	await page.getByRole('button', { name: 'Add panels' }).first().click();
	await page.locator('.panel-drawer, [role=dialog]').getByText('Whiteboard layers').first().click();
	const panel = page.locator('.layer-panel').first();
	if (!(await panel.waitFor({ timeout: 4000 }).then(() => true, () => false))) {
		await page.locator('.stub').filter({ hasText: 'Layers' }).first().click();
		await panel.waitFor();
	}
	return panel;
};
const board = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	const { layers, elements } = boardStore.getSnapshotDocument();
	return { layers: layers.map(({ name }) => name), unsaved: boardStore.hasUnsaved(), on: Object.fromEntries(elements.map((one) => [one.text ?? one.type, layers.find(({ id }) => id === one.layerId)?.name])) };
});
const until = async (page, wanted, message) => {
	for (let attempt = 0; attempt < 150; attempt++) {
		if (wanted(await board(page))) return;
		await page.waitForTimeout(100);
	}
	assert.fail(`${message}: ${JSON.stringify(await board(page))}`);
};
const tool = (page, name) => page.locator(`.wb-rail button[aria-label="${name}"]`).click();
const canvas = (page) => page.locator('.whiteboard-stage canvas').first();
const drag = async (page, from, to) => {
	const box = await canvas(page).boundingBox();
	await page.mouse.move(box.x + from[0], box.y + from[1]);
	await page.mouse.down();
	await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 5 });
	await page.mouse.up();
};
/** What is on screen in this part of the board, and the least red of all points there. */
const look = (page, area) => page.evaluate((area) => {
	const { data } = document.querySelector('.whiteboard-stage canvas').getContext('2d').getImageData(...area);
	return { picture: String(data), red: data.reduce((least, part, at) => (at % 4 ? least : Math.min(least, part)), 255) };
}, area);
const HERE = [410, 110, 160, 100];

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1 }), person)));
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) await openBoard(page);
	const panel = await openLayers(ann);
	const [vector, paint] = [panel.getByRole('button', { name: '+ Vector' }), panel.getByRole('button', { name: '+ Paint' })];

	// A shape and a text on a layer for painting are on screen, for everybody.
	await paint.click();
	const empty = await Promise.all([ann, ben].map((page) => look(page, HERE)));
	await tool(ann, 'Rect');
	await drag(ann, [420, 120], [560, 200]);
	await until(ann, ({ on }) => on.rect === 'Paint 1', 'the rectangle lies on the paint layer');
	await until(ben, ({ on }) => on.rect === 'Paint 1', 'and has reached the other person');
	for (const [index, page] of [ann, ben].entries()) assert.ok((await look(page, HERE)).picture !== empty[index].picture, `person ${index + 1} sees the rectangle`);

	// A soft brush fades into the paper. Its red never goes through black on the way.
	await ann.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.setStyle({ strokeColor: '#f00000', strokeWidth: 40, opacity: 1, hardness: 0.3 }));
	await tool(ann, 'Pen');
	await drag(ann, [430, 480], [560, 480]);
	const { red, picture } = await look(ann, [400, 440, 190, 80]);
	assert.ok(picture.includes('240,0,0,255'), 'the stroke is there');
	assert.ok(red >= 170, `a soft red stroke has no dark edge: ${red}`);

	// The last layer a board takes. After that the buttons say why there are no more.
	while (await vector.isEnabled()) {
		await vector.click();
		if ((await board(ann)).layers.length > MOST) break;
	}
	await until(ann, ({ unsaved }) => !unsaved, 'saved');
	assert.equal((await board(ann)).layers.length, MOST, 'nobody adds a layer that an older page would drop');
	assert.ok(await paint.isDisabled(), 'neither for painting');
	await panel.getByText(`A board can have ${MOST} layers`).waitFor();
	await app.picture(ann, 'whiteboard-layers-most');

	// What is pasted now goes where the person draws, and what is on the top layer is there after a reload.
	await tool(ann, 'Rect');
	await drag(ann, [420, 260], [560, 340]);
	await until(ann, ({ unsaved }) => !unsaved, 'saved again');
	const before = await board(ann);
	await ann.reload();
	await openBoard(ann);
	await until(ann, ({ layers }) => layers.length === MOST, 'every layer is there after a reload');
	assert.deepEqual((await board(ann)).on, before.on, 'and what was drawn is where it was');
	console.log('PASS whiteboard layers');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
