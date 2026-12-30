// Undo and redo with the keys and the buttons, while somebody else paints on the same board: only what this person did
// goes and comes back, in the order they did it.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const board = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	const { layers, elements } = boardStore.getSnapshotDocument();
	return { shapes: elements.map(({ type }) => type).sort().join(), layers: layers.length, painted: layers.filter(({ assetId }) => assetId).length, unsaved: boardStore.hasUnsaved() };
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
const drag = async (page, ...points) => {
	const box = await canvas(page).boundingBox(), [[x, y], ...rest] = points;
	await page.mouse.move(box.x + x, box.y + y);
	await page.mouse.down();
	for (const [x, y] of rest) await page.mouse.move(box.x + x, box.y + y, { steps: 5 });
	await page.mouse.up();
};
/** Whether something of this colour is on screen. */
const shows = (page, red, green, blue) => page.evaluate((wanted) => {
	const all = document.querySelector('.whiteboard-stage canvas'), { data } = all.getContext('2d').getImageData(0, 0, all.width, all.height);
	for (let i = 0; i < data.length; i += 4) if (wanted.every((part, n) => Math.abs(data[i + n] - part) < 3)) return true;
	return false;
}, [red, green, blue]);
const seen = async (page, colour, wanted, message) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await shows(page, ...colour) === wanted) return;
		await page.waitForTimeout(100);
	}
	assert.fail(message);
};
const RED = [224, 0, 0], GREEN = [0, 160, 64];
const colour = (page, strokeColor) => page.evaluate(async (strokeColor) => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.setStyle({ strokeColor, strokeWidth: 12 }), strokeColor);
/** They draw on the layer for painting from now on. */
const onPaint = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	boardStore.setActiveLayerId(boardStore.getSnapshotDocument().layers.find(({ mode }) => mode === 'raster').id);
});

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1 }), person)));
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) {
		await openWorkspace(page, WORKSPACES.whiteboard);
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
	}
	const undo = ann.locator('.wb-rail button[aria-label^="Undo"]'), redo = ann.locator('.wb-rail button[aria-label^="Redo"]');
	assert.ok(await undo.isDisabled(), 'nothing to take back yet');

	// Ann draws a shape and adds a layer for painting, and both of them paint on it.
	await tool(ann, 'Rect');
	await drag(ann, [420, 120], [560, 200]);
	await ann.evaluate(async () => { (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.addRasterLayer('Paint'); });
	await until(ben, ({ layers }) => layers === 2, 'the layer has reached Ben');
	await onPaint(ben);
	await colour(ben, '#00a040');
	await tool(ben, 'Pen');
	await drag(ben, [430, 480], [560, 480]);
	await seen(ann, GREEN, true, 'Ann sees what Ben painted');
	await colour(ann, '#e00000');
	await tool(ann, 'Pen');
	await drag(ann, [430, 380], [560, 380]);
	await seen(ben, RED, true, 'and Ben what Ann painted');

	// Her stroke goes first, then her shape. His paint and the layer under it stay.
	await canvas(ann).click({ button: 'right' }).catch(() => {});
	await ann.keyboard.press('Escape');
	await ann.keyboard.press('Control+z');
	for (const page of [ann, ben]) await seen(page, RED, false, 'the stroke is gone for both');
	await until(ann, ({ shapes }) => shapes === 'rect', 'and the shape is still there');
	await undo.click();
	for (const page of [ann, ben]) {
		await until(page, ({ shapes, layers, painted }) => shapes === '' && layers === 2 && painted === 1, 'only the shape goes');
		await seen(page, GREEN, true, 'what Ben painted stays');
	}
	assert.ok(await undo.isDisabled(), 'nothing is left to take back');
	await redo.click();
	await ann.keyboard.press('Control+Shift+z');
	for (const page of [ann, ben]) {
		await until(page, ({ shapes }) => shapes === 'rect', 'the shape is back');
		await seen(page, RED, true, 'and the stroke');
	}

	// What one sweep of the eraser takes comes back in one step.
	await ann.evaluate(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); boardStore.setActiveLayerId(boardStore.getSnapshotDocument().layers.find(({ mode }) => mode !== 'raster').id); });
	await tool(ann, 'Rect');
	await drag(ann, [420, 240], [560, 320]);
	await until(ben, ({ shapes }) => shapes === 'rect,rect', 'a second shape');
	await tool(ann, 'Eraser');
	await drag(ann, [490, 90], [490, 160], [490, 280]);
	await until(ben, ({ shapes }) => shapes === '', 'both are erased');
	await undo.click();
	for (const page of [ann, ben]) await until(page, ({ shapes, unsaved }) => shapes === 'rect,rect' && !unsaved, 'and both come back');
	console.log('PASS whiteboard undo');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
