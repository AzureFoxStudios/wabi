// A board under fingers and a pen: two fingers move and zoom and leave nothing behind; a second finger never takes over a line;
// where a pen draws, a finger moves and the resting hand does nothing; the other end of the pen erases; and a phone has a few
// large tools with the rest behind one button. The pen here is a made-up one. What is wrong is said at the end.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const wrong = [];
const check = async (name, run) => {
	try {
		await run();
		console.log(`ok ${name}`);
	} catch (error) {
		console.log(`WRONG ${name}: ${String(error.message).split('\n').slice(0, 12).join(' | ')}`);
		wrong.push(name);
	}
};
const until = async (look, wanted, message) => {
	let last;
	for (let attempt = 0; attempt < 60; attempt++) {
		last = await look();
		if (wanted(last)) return last;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.fail(`${message}: ${JSON.stringify(last)}`);
};

try {
	const ann = await app.api.register('ann');
	const page = await app.tab(await app.device({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: true }), ann);
	await skipOwnerSetup(page);
	await openWorkspace(page, WORKSPACES.whiteboard);
	await page.locator('.whiteboard-stage').waitFor();
	await page.getByText('Joining board').waitFor({ state: 'detached' });
	await page.setViewportSize({ width: 390, height: 780 });
	await page.waitForTimeout(400);

	const store = (run, argument) => page.evaluate(`(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return (${run})(boardStore, ${JSON.stringify(argument)}); })()`);
	const things = () => store((board) => board.getSnapshotDocument().elements);
	const view = () => store((board) => { let now; board.subscribe((state) => { now = state.viewport; })(); return now; });
	const wipe = () => store((board) => { board.setViewport({ x: 0, y: 0, zoom: 1 }); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });
	const canvas = page.locator('.whiteboard-stage canvas').last(), rail = page.locator('.wb-rail'), more = page.locator('#wb-more');
	const tool = (name) => rail.getByRole('button', { name, exact: true }).tap();
	const box = await canvas.boundingBox();
	const cdp = await page.context().newCDPSession(page);
	const pause = (ms = 16) => new Promise((resolve) => setTimeout(resolve, ms));
	const touch = async (type, ...at) => {
		await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y, id]) => ({ x: box.x + x, y: box.y + y, id, force: 0.5 })) });
		await pause();
	};
	/** One finger after another takes these ways, all at once and in ten steps. */
	const fingers = async (...ways) => {
		for (let one = 1; one <= ways.length; one++) await touch('touchStart', ...ways.slice(0, one).map(([from], id) => [...from, id]));
		for (let step = 1; step <= 10; step++) await touch('touchMove', ...ways.map(([from, to], id) => [from[0] + (to[0] - from[0]) * step / 10, from[1] + (to[1] - from[1]) * step / 10, id]));
		await touch('touchEnd');
		await pause(60);
	};
	const pen = async (type, [x, y], more = {}) => {
		await cdp.send('Input.dispatchMouseEvent', { type, x: box.x + x, y: box.y + y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force: 0.5, ...more });
		await pause();
	};
	const write = async (from, to) => {
		await pen('mousePressed', from);
		for (let step = 1; step <= 6; step++) await pen('mouseMoved', [from[0] + (to[0] - from[0]) * step / 6, from[1] + (to[1] - from[1]) * step / 6]);
		await pen('mouseReleased', to);
	};
	const near = (one, two, by = 2) => assert.ok(Math.abs(one - two) <= by, `${one} instead of ${two}`);

	await check('two fingers move and zoom, and what lies under them stays there', async () => {
		await wipe();
		await tool('Pen');
		await fingers([[120, 300], [70, 300]], [[220, 300], [270, 300]]);
		const { x, y, zoom } = await view();
		near(zoom, 2, 0.05);
		// The middle of the hand stayed at 170, 300.
		near(x + 170 / zoom, 170);
		near(y + 300 / zoom, 300);
		assert.deepEqual(await things(), [], 'no line is left behind');
		await fingers([[120, 300], [160, 360]], [[220, 300], [260, 360]]);
		const moved = await view();
		near(moved.zoom, zoom, 0.05);
		near((x - moved.x) * zoom, 40, 4);
		near((y - moved.y) * zoom, 60, 4);
		assert.equal(await rail.getByRole('button', { name: /^Undo/ }).isDisabled(), true, 'nothing to take back');
	});

	await check('one finger draws, and a second one that comes later does not take the line away', async () => {
		await wipe();
		await touch('touchStart', [100, 200, 0]);
		for (let step = 1; step <= 20; step++) await touch('touchMove', [100 + step * 5, 200, 0]);
		await pause(250);
		await touch('touchStart', [200, 200, 0], [300, 400, 1]);
		await touch('touchMove', [200, 220, 0], [300, 420, 1]);
		await touch('touchEnd');
		const [line, ...rest] = await until(things, (all) => all.length > 0, 'the line');
		assert.equal(rest.length, 0);
		near(line.width, 100, 12);
		assert.ok(line.height < 20, `it does not jump to the second finger: ${line.height}`);
	});

	await check('two fingers at once with every tool leave nothing on the board', async () => {
		for (const name of ['Pen', 'Eraser', 'Text']) {
			await wipe();
			await tool(name);
			await fingers([[120, 300], [90, 300]], [[220, 300], [250, 300]]);
			assert.deepEqual(await things(), [], name);
			assert.equal(await page.locator('.text-edit-overlay').count(), 0, name);
		}
		await tool('Text');
		await page.touchscreen.tap(box.x + 120, box.y + 200);
		await page.locator('.text-edit-overlay').waitFor();
		await page.keyboard.type('hello');
		await page.keyboard.press('Enter');
		await until(things, (all) => all.length === 1 && all[0].text === 'hello', 'a tap still writes');
	});

	await check('a second finger that comes a moment later takes back what the first one did, and nothing older', async () => {
		const add = (id, x) => store((board, [id, x]) => board.addElement({ id, type: 'rect', x, y: 180, width: 60, height: 60, rotation: 0, zIndex: 1, layerId: board.getSnapshotDocument().activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 4, fillColor: '#ffcccc', borderRadius: 0, createdBy: '', updatedAt: Date.now(), locked: false }), [id, x]);
		const names = async () => (await things()).map(({ id }) => id).sort();
		// All at once, however busy this machine is: later than that the line would stay.
		const late = async ([x, y], far = 20) => {
			await canvas.evaluate((element, [x, y, far]) => {
				const send = (type, pointerId, x, y) => element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, pointerType: 'touch', isPrimary: pointerId === 11, clientX: x, clientY: y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.5 }));
				send('pointerdown', 11, x, y);
				send('pointermove', 11, x + far, y);
				send('pointerdown', 12, x + 120, y + 100);
				for (let step = 1; step <= 5; step++) send('pointermove', 12, x + 120, y + 100 + step * 8);
				send('pointerup', 12, x + 120, y + 140);
				send('pointerup', 11, x + far, y);
			}, [box.x + x, box.y + y, far]);
			await pause(100);
		};
		for (const name of ['Eraser', 'Pen', 'Select']) {
			await wipe();
			await add('a', 40);
			await add('b', 160);
			await tool(name);
			await late([60, 420]);
			assert.deepEqual(await names(), ['a', 'b'], `${name} on empty paper`);
			await store((board) => board.setViewport({ x: 0, y: 0, zoom: 1 }));
			if (name === 'Pen') continue;
			await late([180, 200]);
			assert.deepEqual((await things()).map(({ id, x }) => [id, x]).sort(), [['a', 40], ['b', 160]], `${name} on a box`);
		}
		await wipe();
		await store((board) => board.setTool('flow'));
		await page.touchscreen.tap(box.x + 200, box.y + 300);
		const [{ id, x }] = await until(things, (all) => all.length === 1, 'the tap puts a part there');
		await pause(500);
		await late([200, 300], 10);
		assert.deepEqual((await things()).map((one) => [one.id, one.x]), [[id, x]], 'a part of a flow map');
	});

	await check('on a paint layer as well', async () => {
		await wipe();
		await store((board) => { const layer = board.ensureLayer({ id: 'paint', name: 'Paint', kind: 'custom', mode: 'raster', visible: true, locked: false, opacity: 1 }); board.setActiveLayerId(layer.id); });
		await tool('Pen');
		const painted = () => page.locator('.base-layer').evaluate((element) => { const { data } = element.getContext('2d').getImageData(0, 0, element.width, element.height); let dark = 0; for (let at = 0; at < data.length; at += 4) if (data[at + 3] > 100 && data[at] + data[at + 1] + data[at + 2] < 150) dark++; return dark; });
		const before = await painted();
		await fingers([[120, 300], [90, 300]], [[220, 300], [250, 300]]);
		await pause(300);
		near(await painted(), before, 20);
		// One tap is one dab: with half of the colour it is not darker than that.
		await wipe();
		await store((board) => board.setStyle({ opacity: 0.5, strokeWidth: 24 }));
		const strongest = () => page.evaluate(() => { const { data } = [...document.querySelectorAll('.base-layer')][0].getContext('2d').getImageData(0, 0, 780, 1400); let least = 765; for (let at = 0; at < data.length; at += 4) if (data[at + 3] > 100) least = Math.min(least, data[at] + data[at + 1] + data[at + 2]); return least; });
		const paper = await strongest();
		await page.touchscreen.tap(box.x + 200, box.y + 200);
		const dab = await until(strongest, (now) => now < paper - 100, 'the dab');
		assert.ok(dab > paper * 0.4, `one dab, not two: ${dab} of ${paper}`);
		await store((board) => board.setStyle({ opacity: 1, strokeWidth: 4 }));
		await wipe();
		await fingers([[100, 300], [250, 300]]);
		await until(painted, (dark) => dark > before + 100, 'one finger paints');
		await store((board) => board.setActiveLayerId(board.getSnapshotDocument().layers.find(({ mode }) => mode !== 'raster').id));
	});

	await check('a pen draws, the hand under it does nothing, and a finger moves the board', async () => {
		await wipe();
		await tool('Pen');
		await write([100, 200], [220, 200]);
		await until(things, (all) => all.length === 1, 'the line of the pen');
		await pause(500);
		await fingers([[200, 400], [120, 340]]);
		assert.equal((await things()).length, 1, 'the finger does not draw');
		const { x, y, zoom } = await view();
		assert.equal(zoom, 1);
		near(x, 80, 3);
		near(y, 60, 3);
		await page.getByText('so a finger moves the board now').waitFor();
		await app.picture(page, 'whiteboard-fingers-pen');
		// The hand comes down first, then the pen, and the hand slides along.
		await touch('touchStart', [300, 500, 0]);
		await pen('mousePressed', [100, 300]);
		for (let step = 1; step <= 6; step++) {
			await touch('touchMove', [300 + step * 10, 500, 0]);
			await pen('mouseMoved', [100 + step * 20, 300]);
		}
		await pen('mouseReleased', [220, 300]);
		await touch('touchMove', [390, 520, 0]);
		await touch('touchEnd');
		const after = await view();
		near(after.x, x, 10);
		near(after.y, y, 1);
		assert.equal((await things()).length, 2);
	});

	await check('fingers draw next to a pen when somebody wants that', async () => {
		const paper = page.locator('.wb-paper summary'), both = page.getByRole('switch', { name: 'Fingers draw too' });
		await paper.tap();
		await both.tap();
		await app.picture(page, 'whiteboard-fingers-both');
		await paper.tap();
		await pause(500);
		const before = (await things()).length;
		await fingers([[100, 450], [220, 450]]);
		await until(things, (all) => all.length === before + 1, 'the finger draws');
		// A tap that comes at once after a swipe is none for the browser.
		await pause(500);
		await paper.tap();
		await both.tap();
		await paper.tap();
	});

	await check('the other end of the pen erases, and the pen is still a pen after it', async () => {
		await wipe();
		await store((board) => board.addElement({ id: 'box', type: 'rect', x: 80, y: 180, width: 100, height: 60, rotation: 0, zIndex: 1, layerId: board.getSnapshotDocument().activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 4, fillColor: '#ffcccc', borderRadius: 0, createdBy: '', updatedAt: Date.now(), locked: false }));
		await canvas.evaluate((element, [x, y]) => {
			const send = (type, at, button, buttons) => element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 77, pointerType: 'pen', isPrimary: true, clientX: at, clientY: y, button, buttons, pressure: 0.5 }));
			send('pointerdown', x, 5, 32);
			send('pointermove', x + 20, -1, 32);
			send('pointerup', x + 20, 5, 0);
		}, [box.x + 120, box.y + 210]);
		await until(things, (all) => all.length === 0, 'it is off');
		assert.equal(await rail.getByRole('button', { name: 'Pen', exact: true }).getAttribute('aria-pressed'), 'true');
	});

	await check('a phone has a few large tools, and the rest behind one', async () => {
		for (const [width, height] of [[390, 780], [320, 568]]) {
			await page.setViewportSize({ width, height });
			await pause(300);
			const buttons = await rail.locator('button').evaluateAll((all) => all.map((one) => { const { left, right, width, height } = one.getBoundingClientRect(); return { name: one.getAttribute('aria-label'), left, right, width, height }; }));
			assert.deepEqual(buttons.map(({ name }) => name.split(' (')[0]), ['Select', 'Pen', 'Eraser', 'Text', 'More tools', 'Tool options', 'Undo']);
			for (const one of buttons) assert.ok(one.width >= 40 && one.height >= 44 && one.left >= 0 && one.right <= width, `${width}: ${JSON.stringify(one)}`);
			await tool('More tools');
			await more.waitFor();
			await app.picture(page, `whiteboard-fingers-more-${width}`);
			for (const one of await more.locator('button').all()) { const { x, width: wide, height: high } = await one.boundingBox(); assert.ok(high >= 44 && x >= 0 && x + wide <= width); }
			await more.getByRole('button', { name: 'Rect' }).tap();
			await more.waitFor({ state: 'detached' });
			assert.equal(await rail.getByRole('button', { name: 'More tools' }).getAttribute('aria-pressed'), 'true');
			// The tap that closes the card leaves no dot, and the next one does.
			await wipe();
			await tool('Pen');
			for (const dots of [0, 1]) {
				if (!dots) await tool('More tools');
				await pen('mousePressed', [60, 120]);
				await pen('mouseReleased', [60, 120]);
				await more.waitFor({ state: 'detached' });
				await pause(200);
				assert.equal((await things()).length, dots, `${dots} dots`);
			}
		}
		await page.setViewportSize({ width: 1280, height: 800 });
		await pause(300);
		assert.equal(await rail.locator('button').count(), 14, 'a wide board has them all');
		await app.picture(page, 'whiteboard-fingers-wide');
	});

	assert.deepEqual(wrong, []);
	console.log('PASS whiteboard fingers');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
