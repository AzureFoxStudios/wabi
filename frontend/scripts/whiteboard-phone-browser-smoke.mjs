// A board under a finger, without a keyboard: copy, paste and delete with buttons, also from one board to another; nothing
// snaps when that is switched off; and a new picture is on screen, whatever lies on the board. What is wrong is said at the end.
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
	const ann = await app.api.register('ann');
	const made = await app.api('/channels', { token: ann.token, body: { name: 'second', channel_type: 'text' } });
	assert.equal(made.status, 200, 'a second channel');
	const page = await app.tab(await app.device({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: true }), ann);
	await skipOwnerSetup(page);
	const board = async (channel) => {
		await page.setViewportSize({ width: 1280, height: 800 });
		if (channel) await page.getByRole('button', { name: new RegExp(channel) }).first().click();
		await openWorkspace(page, channel ? { ...WORKSPACES.whiteboard, channel } : WORKSPACES.whiteboard);
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
		await page.setViewportSize({ width: 390, height: 780 });
		await page.waitForTimeout(400);
	};
	await board();
	const store = (run, argument) => page.evaluate(`(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return (${run})(boardStore, ${JSON.stringify(argument)}); })()`);
	const things = () => store((board) => board.getSnapshotDocument().elements);
	const canvas = page.locator('.whiteboard-stage canvas').last();
	const at = async (x, y) => { const box = await canvas.boundingBox(); return [box.x + x, box.y + y]; };
	const tool = (name) => page.locator(`.wb-rail button[aria-label="${name}"]`).click();
	const bar = page.locator('[data-wb-action=selection]'), button = (name) => bar.getByRole('button', { name, exact: true });
	const add = (one) => store((board, one) => {
		const { activeLayerId, viewport } = board.getSnapshotDocument();
		board.addElement({ type: 'rect', width: 100, height: 60, rotation: 0, zIndex: 1, layerId: activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 4, fillColor: '#ffcccc', borderRadius: 0, createdBy: '', updatedAt: Date.now(), locked: false, ...one, x: viewport.x + one.x, y: viewport.y + one.y });
	}, one);
	const wipe = () => store((board) => { board.setViewport({ x: 0, y: 0, zoom: 1 }); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });

	await check('the buttons are there with Select, large enough for a finger, and nothing lies over them', async () => {
		await tool('Pen');
		assert.equal(await bar.count(), 0);
		await tool('Select');
		for (const [width, height] of [[390, 780], [360, 640], [320, 568]]) {
			await page.setViewportSize({ width, height });
			await page.waitForTimeout(300);
			for (const name of ['Copy', 'Paste', 'Delete']) {
				const box = await button(name).boundingBox();
				assert.ok(box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= width, `${name} at ${width}: ${JSON.stringify(box)}`);
				const on = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'), [box.x + box.width / 2, box.y + box.height / 2]);
				assert.equal(on, name, `at ${width} something else is there`);
			}
			await app.picture(page, `whiteboard-phone-buttons-${width}`);
		}
		await page.setViewportSize({ width: 390, height: 780 });
	});

	await check('copy and paste, and it lies where one sees it', async () => {
		await add({ id: 'one', x: 40, y: 80 });
		await page.touchscreen.tap(...await at(90, 110));
		await button('Copy').tap();
		await button('Paste').tap();
		const all = await until(things, (all) => all.length === 2, 'a second one');
		const { viewport } = await store((board) => board.getDocument()), copy = all.find(({ id }) => id !== 'one');
		const left = copy.x - viewport.x, top = copy.y - viewport.y;
		assert.ok(left >= 0 && left + copy.width <= 390 && top >= 0 && top < 600, `on screen: ${left}, ${top}`);
		await app.picture(page, 'whiteboard-phone-pasted');
		await button('Delete').tap();
		await until(async () => (await things()).map(({ id }) => id), ['one'], 'and off again');
	});

	await check('from one board to another', async () => {
		await page.touchscreen.tap(...await at(90, 110));
		await button('Copy').tap();
		await board('second');
		await tool('Select');
		await button('Paste').tap();
		await until(async () => (await things()).map(({ type, width }) => [type, width]), [['rect', 100]], 'it came along');
		await wipe();
		await board('general');
		await wipe();
	});

	await check('without snapping it stays where the hand puts it', async () => {
		await add({ id: 'still', x: 200, y: 90 });
		const drag = async () => {
			await wipe();
			await add({ id: 'still', x: 200, y: 90 });
			await add({ id: 'moved', x: 60, y: 300 });
			await tool('Select');
			await page.mouse.move(...await at(110, 330));
			await page.mouse.down();
			await page.mouse.move(...await at(253, 330), { steps: 8 });
			await page.mouse.up();
			return (await things()).find(({ id }) => id === 'moved').x;
		};
		assert.equal(await drag(), 200, 'it snaps');
		const paper = page.locator('.wb-paper summary');
		await paper.tap();
		const snap = page.getByRole('switch', { name: 'Snap to other things' });
		await snap.tap();
		const sheet = await page.locator('.wb-paper__sheet').boundingBox();
		assert.ok(sheet.x >= 0 && sheet.x + sheet.width <= 390, `all of it is on screen: ${JSON.stringify(sheet)}`);
		await app.picture(page, 'whiteboard-phone-snap');
		await paper.tap();
		assert.equal(await drag(), 203, 'and does not');
		await paper.tap();
		assert.equal(await snap.getAttribute('aria-checked'), 'false');
		await snap.tap();
		await paper.tap();
	});

	await check('a new picture is on screen, also over a filled box and far zoomed in', async () => {
		await wipe();
		await add({ id: 'wall', x: -500, y: -500, width: 2000, height: 2000, fillColor: '#ffcccc' });
		await store((board) => board.setViewport({ x: 100, y: 100, zoom: 3 }));
		const picture = await page.evaluate(async () => {
			const all = Object.assign(document.createElement('canvas'), { width: 900, height: 600 }), context = all.getContext('2d');
			context.fillStyle = '#0066ff';
			context.fillRect(0, 0, 900, 600);
			return all.toDataURL('image/png').split(',')[1];
		});
		await page.locator('.whiteboard-hidden-input').setInputFiles({ name: 'blue.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
		const all = await until(things, (all) => all.some(({ type }) => type === 'image'), 'the picture');
		const { width, height } = all.find(({ type }) => type === 'image');
		assert.ok(width * 3 <= 390 && Math.abs(width / height - 1.5) < 0.01, `it fits: ${width} by ${height}`);
		const middle = () => page.locator('.base-layer').evaluate((element) => [...element.getContext('2d').getImageData(element.width / 2, element.height / 2, 1, 1).data.slice(0, 3)].join());
		await until(middle, '0,102,255', 'blue in the middle');
		await app.picture(page, 'whiteboard-phone-picture');
	});

	assert.deepEqual(wrong, []);
	console.log('PASS whiteboard phone');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
