// Deleting a layer takes along what is on it, also what somebody else drew there. Undo brings all of it back, for both.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const openBoard = async (page) => {
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
};
/** The layers from the lowest up, and the name of the layer each shape is on. */
const board = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'), { sortWhiteboardLayers } = await import('/src/lib/whiteboard/layers.ts');
	const { layers, elements } = boardStore.getSnapshotDocument();
	return { layers: sortWhiteboardLayers(layers).map(({ name, opacity }) => `${name} ${opacity}`), on: elements.map(({ layerId }) => layers.find(({ id }) => id === layerId)?.name).sort(), unsaved: boardStore.hasUnsaved() };
});
const until = async (pages, wanted, message) => {
	for (const page of pages) {
		for (let attempt = 0; ; attempt++) {
			const now = await board(page);
			if (!now.unsaved && JSON.stringify([now.layers, now.on]) === JSON.stringify(wanted)) break;
			assert.ok(attempt < 150, `${message}: ${JSON.stringify(now)}`);
			await page.waitForTimeout(100);
		}
	}
};
const drag = async (page, from, to) => {
	const box = await page.locator('.whiteboard-stage canvas').first().boundingBox();
	await page.mouse.move(box.x + from[0], box.y + from[1]);
	await page.mouse.down();
	await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 5 });
	await page.mouse.up();
};
const rect = async (page, from, to) => {
	await page.locator('.wb-rail button[aria-label="Rect"]').click();
	await drag(page, from, to);
};
const look = (page) => page.locator('.whiteboard-stage canvas').first().evaluate((canvas) => String(canvas.getContext('2d').getImageData(400, 100, 200, 260).data));

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1 }), person)));
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) await openBoard(page);
	await rect(ann, [420, 300], [480, 350]);
	await ann.locator('[data-wb-action=layers]').click();
	const panel = ann.locator('.layer-panel'), erase = panel.getByRole('button', { name: 'Delete', exact: true }), hint = panel.getByText('Unlock the layer to delete it.');
	await panel.waitFor();
	assert.ok(await erase.isDisabled(), 'the last layer stays');
	await panel.getByRole('button', { name: 'Vector', exact: true }).click();
	await panel.locator('.opacity-number').fill('50');
	await panel.locator('.opacity-number').press('Enter');
	await panel.getByRole('button', { name: 'Vector', exact: true }).click();
	await panel.getByRole('button', { name: 'Select Layer 2' }).click();
	await rect(ann, [420, 120], [480, 170]);
	const all = [['Main 1', 'Layer 2 0.5', 'Layer 3 1'], ['Layer 2', 'Layer 2', 'Main']], less = [['Main 1', 'Layer 3 1'], ['Main']];
	// Ben goes to that layer as well.
	await until([ben], [all[0], ['Layer 2', 'Main']], 'the layers have reached Ben');
	await ben.evaluate(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); boardStore.setActiveLayerId(boardStore.getSnapshotDocument().layers.find(({ name }) => name === 'Layer 2').id); });
	await rect(ben, [520, 120], [580, 170]);
	await until([ann, ben], all, 'both drew on it');
	for (const page of [ann, ben]) { await page.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.clearSelection()); await page.mouse.move(700, 500); }
	await ben.waitForTimeout(300);
	const before = await look(ben);

	await panel.locator('[data-lock=locked]').click();
	await hint.waitFor();
	assert.ok(await erase.isDisabled(), 'a locked layer stays');
	await app.picture(ann, 'whiteboard-delete-layer-locked');
	await panel.locator('[data-lock=locked]').click();
	await hint.waitFor({ state: 'detached' });

	await erase.click();
	await ann.getByText('“Layer 2” is deleted with everything on it. Undo brings it back.').waitFor();
	// The message is there, and not halfway on its way in.
	await ann.waitForTimeout(600);
	await app.picture(ann, 'whiteboard-delete-layer');
	await until([ann, ben], less, 'it is gone with everything on it, for both');
	assert.notEqual(await look(ben), before, 'and nobody sees it any more');
	await ann.locator('.whiteboard-stage').hover({ position: { x: 500, y: 450 } });
	await ann.keyboard.press('Control+z');
	await until([ann, ben], all, 'everything is back, in its place');
	await ben.waitForTimeout(300);
	assert.equal(await look(ben), before, 'and looks as before');
	// Ben is on that layer again without having picked it.
	await rect(ben, [520, 220], [580, 270]);
	await until([ann, ben], [all[0], ['Layer 2', ...all[1]]], 'Ben goes on where he was');

	await ann.reload();
	await openBoard(ann);
	await until([ann], [all[0], ['Layer 2', ...all[1]]], 'and it is there after a reload');

	// The same on a phone.
	await ann.setViewportSize({ width: 390, height: 780 });
	await ann.waitForTimeout(500);
	if (!await panel.isVisible()) await ann.locator('[data-wb-action=layers]').click();
	await panel.getByRole('button', { name: 'Select Layer 2' }).click();
	await panel.locator('[data-lock=locked]').click();
	await hint.waitFor();
	const { x, width } = await hint.boundingBox();
	assert.ok(x >= 0 && x + width <= 390, 'the reason is on screen');
	await app.picture(ann, 'whiteboard-delete-layer-phone-locked');
	await panel.locator('[data-lock=locked]').click();
	await erase.click();
	await ann.getByText('“Layer 2” is deleted').waitFor();
	await ann.waitForTimeout(600);
	await app.picture(ann, 'whiteboard-delete-layer-phone');
	await until([ann, ben], less, 'gone from the phone too');
	console.log('PASS whiteboard delete a layer');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
