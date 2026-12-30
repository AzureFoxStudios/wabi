// A whiteboard while the connection goes away and comes back: what is drawn meanwhile stays on screen, is
// saved on top of what somebody else drew in between, and does not bring back what they erased. Where each of them
// looks stays theirs through all of it.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const board = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	const { elements, layers, version } = boardStore.getSnapshotDocument();
	let unsaved;
	boardStore.subscribe((state) => { unsaved = state.isDirty; })();
	return { ids: elements.map(({ id }) => id), painted: layers.filter(({ mode, assetUrl }) => mode === 'raster' && assetUrl).length, unsaved, version };
});
const until = async (page, wanted, message) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		const now = await board(page);
		if (wanted(now)) return now;
		await page.waitForTimeout(100);
	}
	assert.fail(`${message}: ${JSON.stringify(await board(page))}`);
};
const move = async (page, x, y) => {
	const box = await page.locator('.whiteboard-stage canvas').last().boundingBox();
	await page.mouse.move(box.x + x, box.y + y);
	await page.mouse.down();
	await page.mouse.move(box.x + x + 60, box.y + y + 20, { steps: 6 });
	await page.mouse.up();
};
/** Draw with the mouse, and say which stroke that was. */
const draw = async (page, x, y) => {
	const before = (await board(page)).ids;
	await move(page, x, y);
	const { ids } = await until(page, ({ ids }) => ids.length > before.length, 'a stroke is on the board');
	return ids.find((id) => !before.includes(id));
};
const HERS = { x: 40, y: 30, zoom: 1.25 }, HIS = { x: -50, y: 60, zoom: 0.8 };
const lookAt = (page, viewport) => page.evaluate(async (to) => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.setViewport(to), viewport);
const place = (page) => page.evaluate(async () => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	return boardStore.getSnapshotDocument().viewport;
});
/** Whether something lies over the board: with nothing selected or begun that is somebody else's arrow. */
const arrow = (page, there) => page.waitForFunction((there) => {
	const canvas = document.querySelector('.whiteboard-stage .interaction-layer');
	return there === canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value) => value > 0);
}, there, { polling: 200 });
const setConnected = async (page, on) => {
	await page.context().setOffline(!on);
	if (!on) await page.evaluate(async () => (await import('/src/lib/socket-manager.ts')).getSocket().io.engine.close());
};

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1 }), person)));
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) {
		await openWorkspace(page, WORKSPACES.whiteboard);
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
		await page.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.setTool('pen'));
	}
	await lookAt(ann, HERS);
	await lookAt(ben, HIS);
	const stays = await draw(ann, 300, 200), erased = await draw(ann, 300, 300);
	await until(ben, ({ ids }) => ids.includes(stays) && ids.includes(erased), 'the other sees both');
	// Her arrow is there while she moves and goes when she rests. She is still counted.
	await arrow(ben, true);
	await arrow(ben, false);
	await ben.getByText('2 active', { exact: true }).waitFor();
	const { version } = await until(ann, ({ unsaved }) => !unsaved, 'both are saved');
	await until(ben, (now) => now.version === version, 'the saved board has reached the other');
	assert.deepEqual(await place(ben), HIS, 'her save did not move him');

	await setConnected(ann, false);
	const notice = ann.locator('.wb-notice');
	await notice.getByText('Not connected').waitFor();
	const away = await draw(ann, 450, 250);
	await ann.waitForTimeout(2500); // after this long a change is saved
	assert.equal((await board(ann)).unsaved, true, 'without a connection nothing counts as saved');
	await app.picture(ann, 'whiteboard-away');
	const theirs = await draw(ben, 450, 400);
	await ben.evaluate(async (id) => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.deleteElements([id]), erased);
	await until(ben, ({ unsaved }) => !unsaved, 'the other has saved');

	await setConnected(ann, true);
	const everything = [stays, away, theirs].sort();
	const complete = ({ ids, unsaved }) => !unsaved && JSON.stringify([...ids].sort()) === JSON.stringify(everything);
	await until(ann, complete, 'back again, with all of it');
	await until(ben, complete, 'the other has it too');
	await notice.waitFor({ state: 'detached' });
	await app.picture(ann, 'whiteboard-back');
	assert.deepEqual([await place(ann), await place(ben)], [HERS, HIS], 'saves of both and a lost connection moved nobody');

	// The server has it: a new page shows the same.
	await ben.reload();
	await openWorkspace(ben, WORKSPACES.whiteboard);
	await until(ben, complete, 'after opening the app again');
	await lookAt(ben, HIS);

	// The server starts again while somebody draws, who then goes to the chat before it is back.
	await app.server.restart(async () => {
		await notice.getByText('Not connected').waitFor();
		everything.push(await draw(ann, 300, 450));
		everything.sort();
		await openWorkspace(ann, WORKSPACES.chat);
	});
	await until(ben, complete, 'saved although the board was left');
	everything.push(await draw(ben, 200, 350));
	everything.sort();
	await until(ben, complete, 'and he goes on, looking elsewhere');
	await openWorkspace(ann, WORKSPACES.whiteboard);
	await until(ann, complete, 'and there on opening the board again');
	assert.deepEqual(await place(ann), HERS, 'she is where she was before she went to the chat');

	// A painted layer is a picture; one that could not be sent goes when the connection is back.
	await setConnected(ann, false);
	await notice.getByText('Not connected').waitFor();
	await ann.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.addRasterLayer('Paint'));
	await move(ann, 300, 500);
	await setConnected(ann, true);
	await until(ben, ({ painted }) => painted === 1, 'the painted layer has arrived');
	console.log('PASS whiteboard connection');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
