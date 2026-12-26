// Paint layers of a whiteboard are pictures: each stroke must leave everything else on the layer as it was, for
// everybody on the board and after opening it again, whatever is on its way at that moment.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const IMAGES = '**/api/whiteboard/boards/*/images', FILES = '**/api/whiteboard/boards/*/files/*';

/** The colours on screen at these points of the board, as #rrggbb. */
const seen = (page, points) => page.evaluate((points) => {
	const canvas = document.querySelector('.whiteboard-stage canvas'), ctx = canvas.getContext('2d');
	return points.map(([x, y]) => `#${[...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).map((part) => part.toString(16).padStart(2, '0')).join('')}`);
}, points);
/** What each stroke looks like in its middle: its colour, or that it is not there. */
const strokes = {};
const choose = (page, tool, style) => page.evaluate(async ([tool, style]) => {
	const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
	boardStore.setTool(tool);
	boardStore.setStyle({ opacity: 1, hardness: 1, ...style });
}, [tool, style]);
const paint = async (page, name, x, y, colour) => {
	strokes[name] = { x: x + 30, y, colour };
	await choose(page, 'pen', { strokeColor: colour, strokeWidth: 16 });
	await drag(page, x, y);
};
/** Requests of this kind wait until the answer is called. */
const hold = async (page, what) => {
	let go;
	const gate = new Promise((resolve) => (go = resolve));
	await page.route(what, async (route) => { await gate; await route.continue(); });
	return go;
};
const drag = async (page, x, y) => {
	const box = await page.locator('.whiteboard-stage canvas').last().boundingBox();
	await page.mouse.move(box.x + x, box.y + y);
	await page.mouse.down();
	await page.mouse.move(box.x + x + 60, box.y + y, { steps: 6 });
	await page.mouse.up();
};
const there = async (page, names) => {
	const all = Object.entries(strokes);
	const colours = await seen(page, all.map(([, { x, y }]) => [x, y]));
	return all.filter(([, { colour }], index) => colours[index] === colour).map(([name]) => name).join(' ') === names;
};
const until = async (page, names, message) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await there(page, names)) return;
		await page.waitForTimeout(100);
	}
	const all = Object.entries(strokes);
	assert.fail(`${message}. Wanted: ${names}. On screen: ${JSON.stringify(await seen(page, all.map(([, { x, y }]) => [x, y])))} for ${all.map(([name]) => name).join(' ')}`);
};
/** What others change on a layer waits on this page until the answer is called, for at least one change. */
const holdOthers = async (page) => {
	await page.evaluate(async () => {
		const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
		const real = boardStore.updateLayerSilent, waiting = (window.__others = []);
		boardStore.updateLayerSilent = (...change) => waiting.push(change);
		window.__letOthers = () => {
			boardStore.updateLayerSilent = real;
			for (const change of waiting) real(...change);
		};
	});
	return async () => {
		await page.waitForFunction(() => window.__others.length > 0);
		return () => page.evaluate(() => window.__letOthers());
	};
};
/** Only the live connection of this page is gone; files still go. Call the answer to let it come back. */
const cut = async (page) => {
	await page.evaluate(async () => {
		const { io } = (await import('/src/lib/socket-manager.ts')).getSocket();
		io.reconnection(false);
		io.engine.close();
	});
	return () => page.evaluate(async () => {
		const { io } = (await import('/src/lib/socket-manager.ts')).getSocket();
		io.reconnection(true);
		io.connect();
	});
};
const saved = async (page) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		await page.waitForTimeout(100);
		if (await page.evaluate(async () => !(await import('/src/lib/whiteboard/boardStore.ts')).boardStore.hasUnsaved())) return;
	}
	assert.fail('the board is saved');
};
const openBoard = async (page) => {
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
};
const reopen = async (page) => {
	await page.reload();
	await openBoard(page);
};

try {
	const people = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const [ann, ben] = await Promise.all(people.map(async (person) => app.tab(await app.device({ deviceScaleFactor: 1 }), person)));
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) await openBoard(page);
	await ann.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.addRasterLayer('Paint'));

	// Three strokes in different places are all there, for the other person and after opening the board again.
	await paint(ann, 'red', 330, 60, '#e00000');
	await until(ben, 'red', 'the first stroke arrives');
	await paint(ann, 'green', 450, 250, '#00a000');
	await paint(ann, 'blue', 60, 420, '#0000e0');
	await until(ann, 'red green blue', 'what was painted is on screen');
	await until(ben, 'red green blue', 'the other person sees all three');
	await saved(ann);
	await reopen(ann);
	await until(ann, 'red green blue', 'after opening the board again');

	// What is erased or taken back goes for the others as well.
	const erase = strokes.green;
	await choose(ann, 'eraser', { strokeWidth: 30 });
	await drag(ann, erase.x - 30, erase.y);
	await until(ben, 'red blue', 'erased for the other person');
	await ann.keyboard.press('Control+z');
	await until(ann, 'red green blue', 'erasing is taken back');
	await until(ben, 'red green blue', 'erasing is taken back for the other person');
	await ann.keyboard.press('Control+Shift+z');
	await until(ben, 'red blue', 'erased once more');
	await ann.getByRole('button', { name: 'Undo' }).click();
	await until(ben, 'red green blue', 'the button takes it back');

	// A stroke painted while the picture of the one before is on its way.
	let go = await hold(ann, IMAGES);
	await paint(ann, 'first', 60, 460, '#b000b0');
	await paint(ann, 'second', 60, 500, '#00b0b0');
	go();
	await until(ben, 'red green blue first second', 'both arrive');
	await saved(ann);
	await reopen(ben);
	await until(ben, 'red green blue first second', 'both are stored');

	// Painting before the stored picture is here, and when it cannot be loaded.
	go = await hold(ann, FILES);
	await reopen(ann);
	await paint(ann, 'early', 60, 540, '#b06000');
	await until(ann, 'early', 'only what is painted now is on screen');
	go();
	await until(ann, 'red green blue first second early', 'the stored picture comes under it');
	await until(ben, 'red green blue first second early', 'and the other person sees all of it');
	await saved(ann);
	await ann.route(FILES, (route) => route.abort());
	await reopen(ann);
	await paint(ann, 'held', 60, 580, '#606000');
	await ann.getByText('What you painted is not saved yet').waitFor();
	await until(ann, 'held', 'it is on screen');
	await reopen(ben);
	await until(ben, 'red green blue first second early', 'a picture without the rest of the layer does not replace the stored one');
	await ann.unroute(FILES);
	await ann.getByRole('button', { name: 'Retry' }).click();
	await until(ben, 'red green blue first second early held', 'it is stored with everything else');
	await ann.getByText('What you painted is not saved yet').waitFor({ state: 'detached' });
	await until(ann, 'red green blue first second early held', 'and the rest is on screen');

	// Two people on one layer, one after the other and at the same moment.
	await paint(ben, 'ben', 200, 420, '#e00080');
	await until(ann, 'red green blue first second early held ben', 'the first person sees it');
	await paint(ann, 'ann', 200, 460, '#0080e0');
	await until(ben, 'red green blue first second early held ben ann', 'and the other person the next one');
	const both = [await holdOthers(ann), await holdOthers(ben)];
	await paint(ann, 'atonce', 200, 500, '#80e000');
	await paint(ben, 'too', 200, 540, '#8000e0');
	// Both have stored a picture and do not know of the other one.
	for (const letIn of await Promise.all(both.map((come) => come()))) await letIn();
	const all = 'red green blue first second early held ben ann atonce too';
	for (const page of [ann, ben]) await until(page, all, 'neither stroke is lost');
	await ann.keyboard.press('Control+z');
	const without = all.replace(' atonce', '');
	for (const page of [ann, ben]) await until(page, without, 'a step back takes only what this person painted');
	const soft = (page) => page.evaluate(() => String(document.querySelector('.whiteboard-stage canvas').getContext('2d').getImageData(320, 400, 120, 60).data));
	const clean = await soft(ann);
	await choose(ann, 'pen', { strokeColor: '#c04010', strokeWidth: 30, opacity: 0.4, hardness: 0.3 });
	await drag(ann, 350, 430);
	assert.notEqual(await soft(ann), clean, 'a soft stroke is on screen');
	await saved(ann);
	await paint(ben, 'over', 60, 620, '#404040');
	await until(ann, `${without} over`, 'the layer comes back with the stroke of the other person');
	await ann.keyboard.press('Control+z');
	await ann.waitForTimeout(300);
	assert.equal(await soft(ann), clean, 'a step back leaves nothing of the soft stroke');
	await Promise.all([saved(ann), saved(ben)]);
	await reopen(ben);
	await until(ben, `${without} over`, 'after opening the board again');
	assert.equal(await soft(ben), clean, 'and nothing of it is stored');

	// An older app stores only the area of its last stroke. The board opens as it does there, and who has the rest keeps it.
	strokes.older = { x: 230, y: 580, colour: '#400000' };
	await ben.evaluate(async ({ x, y, colour }) => {
		const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
		const { uploadWhiteboardImage } = await import('/src/lib/whiteboard/imageImports.ts');
		let board;
		boardStore.subscribe((state) => (board = state))();
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 20;
		const ctx = canvas.getContext('2d');
		ctx.fillStyle = colour;
		ctx.fillRect(0, 0, 20, 20);
		const blob = await new Promise((resolve) => canvas.toBlob(resolve));
		const { fileId, fileUrl } = await uploadWhiteboardImage(board.boardId, new File([blob], 'layer.png', { type: 'image/png' }));
		boardStore.updateLayer(board.activeLayerId, { mode: 'raster', assetId: fileId, assetUrl: fileUrl, pixelWidth: 20, pixelHeight: 20, assetOffsetX: x - 10, assetOffsetY: y - 10 });
	}, strokes.older);
	await until(ann, `${without} over older`, 'what is around it stays');
	await saved(ben);
	await reopen(ben);
	await until(ben, 'older', 'the board as an older app stored it');
	await paint(ann, 'after', 200, 620, '#004000');
	await until(ben, `${without} over older after`, 'the next stroke brings the rest back');

	// Going elsewhere right after a stroke.
	go = await hold(ann, IMAGES);
	await paint(ann, 'leaving', 200, 660, '#000040');
	await openWorkspace(ann, WORKSPACES.chat);
	go();
	await until(ben, `${without} over older after leaving`, 'it is stored although the person left');
	await openBoard(ann);
	await until(ann, `${without} over older after leaving`, 'and there when the person comes back');

	// Two people on one layer, and what one of them paints comes with the saved board only: the picture is stored after
	// leaving, or while the live connection is gone. Each of the strokes needs a larger picture than the one before.
	await Promise.all([saved(ann), saved(ben)]);
	await ann.evaluate(async () => (await import('/src/lib/whiteboard/boardStore.ts')).boardStore.addRasterLayer('Shared'));
	const shared = (page) => page.evaluate(async () => {
		const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
		const layers = boardStore.getSnapshotDocument().layers.filter(({ mode }) => mode === 'raster');
		if (layers.at(-1).name === 'Shared') boardStore.setActiveLayerId(layers.at(-1).id);
		return layers.map(({ name }) => name).join(' ');
	});
	const oneLayer = async (message) => {
		for (const page of [ann, ben]) assert.equal(await shared(page), 'Paint Shared', message);
	};
	let now = `${without} over older after leaving low middle`;
	await paint(ann, 'low', 340, 640, '#a01010');
	await paint(ann, 'middle', 340, 560, '#10a010');
	for (const page of [ann, ben]) await until(page, now, 'the second layer is there for both');
	await saved(ann);
	await oneLayer('and both paint on it');
	await paint(ben, 'before', 340, 500, '#1010a0');
	now += ' before';
	await until(ann, now, 'the first person sees it');
	await ann.route(IMAGES, async (route) => { await new Promise((resolve) => setTimeout(resolve, 700)); await route.continue(); });
	await paint(ann, 'higher', 510, 60, '#a0a010');
	await openWorkspace(ann, WORKSPACES.chat);
	now += ' higher';
	await until(ben, now, 'what was painted just before leaving is there, and nothing has moved');
	await openBoard(ann);
	await until(ann, now, 'also when the person comes back');
	await ann.unroute(IMAGES);
	await Promise.all([saved(ann), saved(ben)]);
	await reopen(ben);
	await until(ben, now, 'and after opening the board again');
	await oneLayer('it is still one layer');

	for (const [round, [y, name, late]] of [[440, 'soon', false], [380, 'late', true], [320, 'again', false]].entries()) {
		const back = await cut(ann);
		await paint(ann, `${name}ann`, 340, y, `#30${round}0c0`);
		await paint(ben, `${name}ben`, 510, y - 30, `#c0${round}030`);
		now += ` ${name}ann ${name}ben`;
		if (late) await saved(ben);
		await back();
		for (const page of [ann, ben]) await until(page, now, `the connection was gone for a moment (${name})`);
		await oneLayer('nobody gets a second one');
	}
	await Promise.all([saved(ann), saved(ben)]);
	for (const page of [ann, ben]) {
		await reopen(page);
		await until(page, now, 'all of it is stored at its place');
	}
	await oneLayer('one layer is stored');
	console.log('PASS whiteboard paint');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
