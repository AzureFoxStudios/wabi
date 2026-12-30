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
	const [vector, paint] = [panel.getByRole('button', { name: 'Vector', exact: true }), panel.getByRole('button', { name: 'Paint', exact: true })];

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

	// A pen that draws nothing says why.
	const names = async () => (await board(ann)).layers;
	const top = (await names()).length;
	await ann.locator('[data-wb-action=layers]').click();
	const row = ann.locator('.layer-row.active');
	await row.waitFor();
	await ann.locator('[data-lock=locked]').click();
	await tool(ann, 'Pen');
	await drag(ann, [420, 420], [560, 420]);
	await ann.locator('.whiteboard-import-overlay').getByText('is locked').waitFor();
	await ann.locator('[data-lock=locked]').click();
	assert.equal((await names()).length, top, 'locking changes nothing else');

	// A hidden one keeps the pen from drawing. Shapes that show are still erased, and flow parts find another layer.
	await row.locator('.layer-icon-btn').first().click();
	await drag(ann, [420, 420], [560, 420]);
	await ann.locator('.whiteboard-import-overlay').getByText('is hidden').waitFor();
	const things = () => ann.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.getSnapshotDocument().elements.map(({ type }) => type));
	const all = await things();
	await tool(ann, 'Eraser');
	await drag(ann, [490, 90], [490, 160]);
	assert.equal((await things()).length, all.length - 1, 'the shape on the other layer is erased');
	await ann.keyboard.press('Control+z');
	await ann.keyboard.press('f');
	await drag(ann, [420, 560], [421, 561]);
	assert.deepEqual((await things()).sort(), [...all, 'flow-node'].sort(), 'it is back, and a flow part is there');
	await ann.keyboard.press('Control+z');
	await tool(ann, 'Pen');
	await row.locator('.layer-icon-btn').first().click();

	// On a phone the layers are one tap away. Whoever may only look sees them, and changes nothing.
	const phone = await app.tab(await app.device({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true }), people[1]);
	await openBoard(phone);
	// The board stays where it is when a line is selected: else a trembling finger moves the line.
	await tool(phone, 'Pen');
	await drag(phone, [120, 300], [260, 300]);
	await tool(phone, 'Select');
	const lines = () => phone.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.getSnapshotDocument().elements.filter(({ type }) => type === 'stroke').map(({ id, y }) => [id, y]));
	const [[, lay]] = await lines(), stage = JSON.stringify(await phone.locator('.whiteboard-stage').boundingBox());
	await drag(phone, [190, 300], [190, 301]);
	const math = phone.locator('[data-wb-action=recognize]');
	await math.waitFor();
	assert.equal(JSON.stringify(await phone.locator('.whiteboard-stage').boundingBox()), stage, 'the board did not move');
	const [[, lies]] = await lines();
	assert.ok(Math.abs(lies - lay) <= 2, `the line moved by ${lies - lay}`);
	assert.ok((await math.boundingBox()).height >= 44, 'the button is large enough');
	assert.match(await math.evaluate((one) => getComputedStyle(one).backgroundColor), /^rgb\(|^#|^color\([^/]*\)$|^oklch\([^/]*\)$/, 'the board does not show through its words');
	await app.picture(phone, 'whiteboard-recognize-phone');
	const button = phone.locator('[data-wb-action=layers]'), size = await button.boundingBox();
	assert.ok(size.width >= 44 && size.height >= 44 && size.x + size.width <= 390, `the button is on screen and large enough: ${JSON.stringify(size)}`);
	await button.click();
	await phone.locator('.layer-panel .layer-row').first().waitFor();
	assert.ok(await phone.locator('.layer-panel [data-lock=locked]').isVisible(), 'they can change it as well');
	await app.picture(phone, 'whiteboard-layers-phone');
	await ann.evaluate(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); boardStore.setWhiteboardPolicy({ ...boardStore.getSnapshotDocument().policy, drawRole: 'owner' }); });
	await phone.locator('.layer-panel').getByText('You can only look at this board').waitFor();
	assert.equal(await phone.locator('.layer-panel [data-lock]').count(), 0, 'nothing is left to change');
	for (const off of await phone.locator('.layer-panel .layer-icon-btn').all()) assert.ok(await off.isDisabled());
	await app.picture(phone, 'whiteboard-layers-look-only');
	// The other one is at a computer, and pulls at a shape and at its corner.
	const place = () => ben.evaluate(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return JSON.stringify(boardStore.getSnapshotDocument().elements.map(({ id, x, y, width }) => [id, Math.round(x), Math.round(y), Math.round(width)])); });
	await ben.getByText('You can only look at this board').or(ben.locator('.wb-notice')).first().waitFor();
	const was = await place();
	await tool(ben, 'Select');
	await drag(ben, [490, 160], [600, 300]);
	await drag(ben, [560, 200], [640, 260]);
	await ben.waitForTimeout(500);
	assert.equal(await place(), was, 'nothing moves for whoever may only look');
	console.log('PASS whiteboard layers');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
