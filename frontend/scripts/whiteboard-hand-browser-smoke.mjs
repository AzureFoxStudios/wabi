// What a hand expects of a board, done with the mouse and the keyboard while somebody else looks on: turning, pushing with
// the arrow keys, copying and pasting here and onto another board, and finding a drawing again.
// All of it is tried, and what is wrong is said at the end.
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
	for (let attempt = 0; attempt < 100; attempt++) {
		last = await look();
		if (typeof wanted === 'function' ? wanted(last) : JSON.stringify(last) === JSON.stringify(wanted)) return last;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.fail(`${message}: ${JSON.stringify(last)}`);
};

try {
	const ann = await app.api.register('ann'), ben = await app.api.register('ben');
	const made = await app.api('/channels', { token: ann.token, body: { name: 'second', channel_type: 'text' } });
	assert.equal(made.status, 200, 'a second channel');
	const board = async (page) => {
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
	};
	const open = async (person, first = false) => {
		const page = await app.tab(await app.device({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }), person);
		if (first) await skipOwnerSetup(page);
		await openWorkspace(page, WORKSPACES.whiteboard);
		await board(page);
		return page;
	};
	const page = await open(ann, true), other = await open(ben);
	const store = (on, run, argument) => on.evaluate(`(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return (${run})(boardStore, ${JSON.stringify(argument)}); })()`);
	const things = (on) => store(on, (board) => board.getSnapshotDocument().elements);
	const view = () => store(page, (board) => board.getSnapshotDocument().viewport);
	const canvas = page.locator('.whiteboard-stage canvas').last();
	const at = async (x, y) => { const box = await canvas.boundingBox(); return [box.x + x, box.y + y]; };
	const tool = (name) => page.locator(`.wb-rail button[aria-label="${name}"]`).click();
	const drag = async (from, to) => {
		await page.mouse.move(...await at(...from));
		await page.mouse.down();
		await page.mouse.move(...await at(...to), { steps: 8 });
		await page.mouse.up();
	};
	const add = (one) => store(page, (board, one) => {
		const { activeLayerId } = board.getSnapshotDocument();
		board.addElement({ width: 160, height: 100, rotation: 0, zIndex: 1, layerId: activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 3, fillColor: '#ffcccc', createdBy: '', updatedAt: Date.now(), locked: false, ...one });
	}, one);
	const wipe = () => store(page, (board) => { board.setViewport({ x: 0, y: 0, zoom: 1 }); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });
	const about = (value, wanted, off = 1) => Math.abs(value - wanted) <= off;
	/** The colour in the middle of what is seen there, on the page of somebody. */
	const color = (on, x, y) => on.locator('.whiteboard-stage canvas').first().evaluate((element, [x, y]) => [...element.getContext('2d').getImageData(x, y, 1, 1).data.slice(0, 3)].join(), [x, y]);

	await check('a box is turned by its handle, for everybody', async () => {
		await wipe();
		await add({ id: 'box', type: 'rect', x: 420, y: 250, borderRadius: 0 });
		await tool('Select');
		await page.mouse.click(...await at(500, 300));
		// The handle stands 30 over the box; a quarter turn puts it 80 to the right of the middle.
		await drag([500, 220], [600, 300]);
		const [box] = await until(() => things(page), ([one]) => one?.angle > 0, 'it is turned');
		assert.ok(about(box.angle, Math.PI / 2, 0.03), `a quarter turn: ${box.angle}`);
		await until(() => things(other), ([one]) => one?.angle === box.angle, 'the other one has it');
		await page.waitForTimeout(400);
		assert.equal(await color(page, 500, 370), '255,204,204', 'it stands upright now');
		assert.notEqual(await color(page, 430, 300), '255,204,204', 'and no longer lies there');
		await app.picture(page, 'whiteboard-turned');
		await page.keyboard.press('Control+z');
		await until(() => things(page), ([one]) => !one.angle, 'one step back');
		await until(() => things(other), ([one]) => !one.angle, 'for the other one too');
	});

	await check('the arrow keys push what is selected, one press is one step, and in the chat they do nothing here', async () => {
		await wipe();
		await add({ id: 'box', type: 'rect', x: 420, y: 250, borderRadius: 0 });
		await tool('Select');
		await page.mouse.click(...await at(500, 300));
		for (const key of ['ArrowRight', 'ArrowRight', 'ArrowDown', 'Shift+ArrowRight']) await page.keyboard.press(key);
		await until(async () => (await things(page)).map(({ x, y }) => [x, y]), [[432, 251]], 'pushed');
		await until(async () => (await things(other)).map(({ x, y }) => [x, y]), [[432, 251]], 'for the other one too');
		const place = async () => (await things(page)).map(({ x, y }) => [x, y]);
		await page.keyboard.press('Control+z');
		await until(place, [[422, 251]], 'one step back');
		for (let step = 0; step < 3; step++) await page.keyboard.press('Control+z');
		await until(place, [[420, 250]], 'all of them');
		// Held, it goes on, and that is one step.
		for (let time = 0; time < 5; time++) await page.keyboard.down('ArrowRight');
		await page.keyboard.up('ArrowRight');
		await until(place, [[425, 250]], 'held');
		await page.keyboard.press('Control+z');
		await until(place, [[420, 250]], 'one step for all of it');
		// Somebody who pressed somewhere else on the page scrolls there.
		await page.evaluate(() => { const other = document.createElement('p'); other.id = 'elsewhere'; other.textContent = 'words'; other.style.cssText = 'position:fixed;inset:0 auto auto 0;z-index:9999;margin:0;background:white'; document.body.append(other); });
		await page.locator('#elsewhere').dblclick();
		await page.evaluate(() => document.activeElement?.blur?.());
		await page.keyboard.press('ArrowRight');
		assert.deepEqual(await place(), [[420, 250]], 'nothing moved');
		// Words are marked there now. What is taken hold of here counts all the same.
		await page.mouse.click(...await at(500, 300));
		assert.equal(await page.evaluate(() => getSelection().toString()), '');
		await page.evaluate(() => document.querySelector('#elsewhere').remove());
	});

	await check('copied, pasted and cut', async () => {
		await wipe();
		await add({ id: 'box', type: 'rect', x: 420, y: 250, borderRadius: 0 });
		await tool('Select');
		await page.mouse.click(...await at(500, 300));
		await page.keyboard.press('Control+c');
		await page.mouse.move(...await at(480, 480));
		await page.waitForTimeout(100);
		await page.keyboard.press('Control+v');
		const both = await until(() => things(page), (all) => all.length === 2, 'there are two');
		const copy = both.find(({ id }) => id !== 'box');
		assert.deepEqual([copy.x, copy.y], [400, 430], 'where the pointer is');
		await page.keyboard.press('Control+x');
		await until(async () => (await things(page)).map(({ id }) => id), ['box'], 'cut out');
		// With the pointer still in the middle of it.
		await page.mouse.click(...await at(500, 300));
		await page.keyboard.press('Control+c');
		await page.keyboard.press('Control+v');
		await until(async () => (await things(page)).map(({ x, y }) => [x, y]), [[420, 250], [440, 270]], 'a copy does not hide what it was made of');
		await page.keyboard.press('Control+x');
		await until(async () => (await things(page)).length, 1, 'and is cut out again');
		await page.keyboard.press('Control+v');
		await until(async () => (await things(other)).length, 2, 'and in again, for the other one too');
	});

	await check('from one board to another, the picture as well', async () => {
		await wipe();
		await page.evaluate(async () => {
			const all = Object.assign(document.createElement('canvas'), { width: 200, height: 120 }), context = all.getContext('2d');
			context.fillStyle = '#0066ff';
			context.fillRect(0, 0, 200, 120);
			window.blue = all.toDataURL();
		});
		const blue = Buffer.from((await page.evaluate(() => window.blue)).split(',')[1], 'base64');
		await page.locator('.whiteboard-hidden-input').setInputFiles({ name: 'blue.png', mimeType: 'image/png', buffer: blue });
		const [picture] = await until(() => things(page), (all) => all.length === 1, 'a picture');
		// A picture that comes from outside gets a layer that is locked, to draw over it.
		await store(page, (board, id) => board.setLayerLocked(id, false), picture.layerId);
		await add({ id: 'text', type: 'text', x: picture.x, y: picture.y + picture.height + 20, width: 120, height: 24, angle: 0.5, text: 'Hello there', fontSize: 20, fontFamily: 'sans-serif', textAlign: 'left', strokeColor: '#111111', fillColor: 'transparent' });
		await tool('Select');
		await page.locator('.whiteboard-canvas-container').focus();
		await page.keyboard.press('Control+a');
		await page.keyboard.press('Control+c');
		await page.getByRole('button', { name: /second/ }).first().click();
		await page.waitForTimeout(500);
		if (!(await page.locator('.whiteboard-stage').isVisible())) await openWorkspace(page, { ...WORKSPACES.whiteboard, channel: 'second' });
		await board(page);
		await until(() => things(page), [], 'another board, and empty');
		await page.mouse.move(...await at(440, 350));
		await page.waitForTimeout(100);
		// Straight after the click in the sidebar, without a press on the board.
		await page.keyboard.press('Control+v');
		const there = await until(() => things(page), (all) => all.length === 2, 'both came along');
		const [mine, words] = ['image', 'text'].map((type) => there.find((one) => one.type === type));
		assert.notEqual(mine.src, picture.src, 'the picture belongs to this board now');
		assert.deepEqual([words.text, words.angle], ['Hello there', 0.5]);
		const seen = await view();
		await until(() => color(page, Math.round((mine.x + mine.width / 2 - seen.x) * seen.zoom), Math.round((mine.y + mine.height / 2 - seen.y) * seen.zoom)), '0,102,255', 'and is seen');
		await app.picture(page, 'whiteboard-pasted');
	});

	await check('a drawing far away is found again', async () => {
		await wipe();
		await add({ id: 'far', type: 'rect', x: 9000, y: 7000, borderRadius: 0 });
		await add({ id: 'farther', type: 'rect', x: 12000, y: 7600, borderRadius: 0 });
		const bar = page.locator('.zoom-bar'), all = bar.locator('[data-wb-action=show-all]');
		await until(() => all.innerText(), (words) => words.trim().length > 0, 'the button says so in words');
		await app.picture(page, 'whiteboard-lost');
		await all.click();
		const far = await view(), size = await canvas.boundingBox();
		assert.ok(far.x < 9000 && far.y < 7000 && far.x + size.width / far.zoom > 12160 && far.y + size.height / far.zoom > 7700, `all of it: ${JSON.stringify(far)}`);
		await until(() => all.innerText(), (words) => !words.trim(), 'and is only a button again');
		await app.picture(page, 'whiteboard-found');
		await bar.locator('.zoom-bar__percent').click();
		assert.equal((await view()).zoom, 1);
		await bar.getByRole('button', { name: 'Zoom in' }).click();
		assert.equal((await view()).zoom, 1.25);
		await page.locator('.whiteboard-canvas-container').focus();
		await page.keyboard.press('Shift+Digit1');
		assert.deepEqual(await view(), far, 'Shift+1');
		await page.keyboard.press('Shift+Digit0');
		assert.equal((await view()).zoom, 1, 'Shift+0');
	});

	await check('on a phone the zoom stands clear of the tools', async () => {
		for (const [width, height] of [[390, 780], [360, 640]]) {
			await page.setViewportSize({ width, height });
			await page.waitForTimeout(500);
			await app.picture(page, `whiteboard-zoom-${width}`);
			const boxes = await page.evaluate(() => ['.zoom-bar', '.wb-rail'].map((one) => { const { left, top, right, bottom } = document.querySelector(one).getBoundingClientRect(); return { left, top, right, bottom }; }));
			const [zoom, tools] = boxes;
			assert.ok(zoom.right <= width && zoom.left >= 0 && (zoom.bottom <= tools.top || zoom.top >= tools.bottom || zoom.right <= tools.left || zoom.left >= tools.right), `${width}: ${JSON.stringify(boxes)}`);
			const slim = await page.locator('.zoom-bar button:visible').evaluateAll((all) => all.map((one) => { const { width, height } = one.getBoundingClientRect(); return Math.min(width, height); }));
			assert.ok(slim.every((side) => side >= 44), `large enough for a finger: ${slim}`);
			await tool('Pen');
			if (!(await page.locator('#wb-options').isVisible())) await page.locator('[aria-controls=wb-options]').click();
			await page.locator('#wb-options').waitFor();
			assert.equal(await page.locator('.zoom-bar').isVisible(), false, 'not half under the options');
			await page.locator('[aria-controls=wb-options]').click();
			await page.locator('.zoom-bar').waitFor();
		}
	});

	assert.deepEqual(wrong, []);
	console.log('PASS whiteboard hand');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
