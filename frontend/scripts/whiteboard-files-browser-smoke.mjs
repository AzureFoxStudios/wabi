// What a board gives away and takes back: a picture of all of it or of the selection, and a backup that can be loaded.
// And what is dragged snaps to what is near it. Done with the mouse; what is wrong is said at the end.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
	const page = await app.tab(await app.device({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }), ann);
	await skipOwnerSetup(page);
	const board = async () => {
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
	};
	await openWorkspace(page, WORKSPACES.whiteboard);
	await board();
	const store = (run, argument) => page.evaluate(`(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return (${run})(boardStore, ${JSON.stringify(argument)}); })()`);
	const things = () => store((board) => board.getSnapshotDocument().elements);
	const canvas = page.locator('.whiteboard-stage canvas').last();
	const at = async (x, y) => { const box = await canvas.boundingBox(); return [box.x + x, box.y + y]; };
	const tool = (name) => page.locator(`.wb-rail button[aria-label="${name}"]`).click();
	const add = (one) => store((board, one) => {
		const { activeLayerId } = board.getSnapshotDocument();
		board.addElement({ type: 'rect', width: 160, height: 100, rotation: 0, zIndex: 1, layerId: activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 4, fillColor: '#ffcccc', borderRadius: 0, createdBy: '', updatedAt: Date.now(), locked: false, ...one });
	}, one);
	const wipe = () => store((board) => { board.setViewport({ x: 0, y: 0, zoom: 1 }); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });
	const menu = async (name) => {
		await page.locator('[data-wb-action=files]').click();
		await page.getByRole('menuitem', { name }).click();
	};
	const saved = async (name) => {
		const [file] = await Promise.all([page.waitForEvent('download'), menu(name)]);
		return { name: file.suggestedFilename(), data: await readFile(await file.path()) };
	};
	/** How large the picture is, and the colour at each of these places. */
	const read = ({ data }, places) => page.evaluate(async ([data, places]) => {
		const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0))], { type: 'image/png' }));
		const all = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height }), context = all.getContext('2d');
		context.drawImage(picture, 0, 0);
		const { data: all4 } = context.getImageData(0, 0, picture.width, picture.height), blue = all4.findIndex((value, n) => n % 4 === 2 && value === 255 && all4[n - 1] === 102 && all4[n - 2] === 0) >= 0;
		return { blue, size: [picture.width, picture.height], colors: places.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)].join()) };
	}, [data.toString('base64'), places]);

	await check('what is dragged snaps, with a line', async () => {
		await add({ id: 'still', x: 420, y: 150 });
		await add({ id: 'moved', x: 330, y: 450 });
		await tool('Select');
		await page.mouse.move(...await at(410, 500));
		await page.mouse.down();
		await page.mouse.move(...await at(504, 470), { steps: 8 });
		await page.waitForTimeout(200);
		await app.picture(page, 'whiteboard-snapped');
		const line = await canvas.evaluate((element) => { const { data } = element.getContext('2d').getImageData(415, 300, 12, 1); return [...data].filter((_, n) => n % 4 === 3).some((ink) => ink > 100); });
		await page.mouse.up();
		assert.deepEqual((await things()).map(({ id, x, y }) => [id, x, y]), [['still', 420, 150], ['moved', 420, 420]]);
		assert.ok(line, 'the line between the two');
		await page.waitForTimeout(200);
		assert.ok(await canvas.evaluate((element) => !element.getContext('2d').getImageData(415, 300, 12, 1).data.some((ink) => ink > 0)), 'and it goes when the hand lets go');
	});

	await check('a picture has the colour of the board, and all of it', async () => {
		await wipe();
		await store((board) => board.setCanvasBgColor('#103050'));
		await add({ id: 'a', x: 100, y: 100 });
		await add({ id: 'b', type: 'arrow', arrowHead: 'end', x: 3000, y: 2000, width: -900, height: -500, strokeColor: '#00ff00', strokeWidth: 20 });
		// 2904 by 1904 with the half line of the box and the wide head of the arrow, twice as many pixels as fit.
		const picture = await saved(/Picture of the board/), { size, colors } = await read(picture, [[3, 3], [90, 90]]);
		assert.match(picture.name, /\.png$/);
		assert.ok(size[0] * size[1] <= 16_000_000 && size[0] > 3000, `its size: ${size}`);
		assert.equal(colors[0], '16,48,80', 'the colour behind');
		assert.equal(colors[1], '255,204,204', 'and what is on it');
	});

	await check('paint is in it, also far from everything else', async () => {
		await wipe();
		await add({ id: 'a', x: 1500, y: 1500 });
		await store((board) => { const { id } = board.addRasterLayer('Paint'); board.setActiveLayerId(id); board.setStyle({ strokeColor: '#ffff00', strokeWidth: 40, opacity: 1, hardness: 1 }); });
		await tool('Pen');
		await page.mouse.move(...await at(500, 300));
		await page.mouse.down();
		await page.mouse.move(...await at(580, 300), { steps: 10 });
		await page.mouse.up();
		await page.waitForTimeout(500);
		const picture = await saved(/Picture of the board/), { size, colors } = await read(picture, [[52, 52], [80, 104]]);
		await app.picture(page, 'whiteboard-painted');
		assert.ok(size[0] > 2300, `both are in it: ${size}`);
		assert.ok(colors.includes('255,255,0'), `the paint: ${colors}`);
	});

	await check('only the selection', async () => {
		await tool('Select');
		await page.locator('[data-wb-action=files]').click();
		assert.ok(await page.getByRole('menuitem', { name: /Picture of the selection/ }).isDisabled(), 'nothing is selected');
		await app.picture(page, 'whiteboard-files');
		await page.keyboard.press('Escape');
		await store((board) => { board.setActiveLayerId(board.getSnapshotDocument().layers[0].id); board.select(['a']); });
		const { size, colors } = await read(await saved(/Picture of the selection/), [[3, 3], [200, 150]]);
		assert.deepEqual([size, colors], [[456, 336], ['16,48,80', '255,204,204']]);
	});

	await check('code is in it in its colors, also when nobody has seen that part of the board yet', async () => {
		await wipe();
		let asked = 0;
		await page.route(/prismGrammars/, async (route) => { asked++; await new Promise((go) => setTimeout(go, 1500)); await route.continue(); });
		await add({ id: 'code', type: 'code', x: 3000, y: 2000, width: 400, height: 120, code: 'fn main() {}', language: 'rust', fontSize: 40 });
		const { data } = await saved(/Picture of the board/);
		const keyword = await page.evaluate(async (data) => {
			const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0))], { type: 'image/png' }));
			const context = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height }).getContext('2d');
			context.drawImage(picture, 0, 0);
			const all = context.getImageData(0, 0, picture.width, picture.height).data;
			return all.some((value, n) => n % 4 === 0 && value === 197 && all[n + 1] === 134 && all[n + 2] === 192);
		}, data.toString('base64'));
		await page.unroute(/prismGrammars/);
		assert.deepEqual([asked, keyword], [1, true], 'asked for once, and in the picture');
	});

	await check('a backup brings back what is gone, with its pictures, here and on another board', async () => {
		// Behind the proxy of the guide a page may not fetch everything. Here only the live connection may come from another address.
		const allowed = /connect-src ([^;]*)/.exec(await readFile(new URL('../../Caddyfile.proxy', import.meta.url), 'utf8'))[1];
		await page.evaluate((rule) => document.head.append(Object.assign(document.createElement('meta'), { httpEquiv: 'Content-Security-Policy', content: rule })), `connect-src ${allowed} http: ws:`);
		await wipe();
		await add({ id: 'box', x: 420, y: 200, angle: 0.5 });
		const blue = await page.evaluate(() => { const all = Object.assign(document.createElement('canvas'), { width: 200, height: 120 }), context = all.getContext('2d'); context.fillStyle = '#0066ff'; context.fillRect(0, 0, 200, 120); return all.toDataURL(); });
		await page.locator('.whiteboard-hidden-input').first().setInputFiles({ name: 'blue.png', mimeType: 'image/png', buffer: Buffer.from(blue.split(',')[1], 'base64') });
		const both = await until(things, (all) => all.length === 2, 'a picture');
		await store((board, id) => board.setLayerLocked(id, false), both.find(({ type }) => type === 'image').layerId);
		const file = await saved(/^Backup/), before = await things();
		assert.match(file.name, /\.json$/);
		const load = async () => {
			await page.locator('[data-wb-action=backup-file]').setInputFiles({ name: file.name, mimeType: 'application/json', buffer: file.data });
			await page.locator('.wb-notice').getByText(/back on the board|on the board already|Nothing new|could not/).waitFor();
			const said = await page.locator('.wb-notice').innerText();
			await page.locator('.wb-notice').getByRole('button', { name: 'Dismiss' }).click();
			return said;
		};
		assert.match(await load(), /^(Everything in this backup is on the board already|Nothing new came onto the board\s+One paint layer is there already)/);
		await wipe();
		assert.match(await load(), /2 things are back/);
		assert.deepEqual((await things()).map(({ id, x, y, angle }) => [id, x, y, angle]).sort(), before.map(({ id, x, y, angle }) => [id, x, y, angle]).sort());
		await app.picture(page, 'whiteboard-loaded');
		await page.locator('.whiteboard-canvas-container').focus();
		await page.keyboard.press('Control+z');
		await until(async () => (await things()).length, 0, 'one step takes all of it back');
		await page.getByRole('button', { name: /second/ }).first().click();
		await page.waitForTimeout(500);
		if (!(await page.locator('.whiteboard-stage').isVisible())) await openWorkspace(page, { ...WORKSPACES.whiteboard, channel: 'second' });
		await board();
		await until(things, [], 'another board, and empty');
		// Nothing of it is near the screen, so the board itself does not load its picture.
		await store((board) => board.setViewport({ x: -90000, y: 0, zoom: 1 }));
		assert.match(await load(), /3 things are back/);
		const whole = await read(await saved(/Picture of the board/), []);
		assert.ok(whole.blue, 'the picture that was never on screen is in the picture of the board');
		const sent = [];
		page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/images')) sent.push(request.url()); });
		await store((board) => { const { id } = board.getSnapshotDocument().layers.find(({ mode }) => mode === 'raster'); board.setViewport({ x: 0, y: 0, zoom: 1 }); board.setActiveLayerId(id); board.setStyle({ strokeColor: '#ffff00', strokeWidth: 40, opacity: 1, hardness: 1 }); });
		await tool('Pen');
		await page.mouse.move(...await at(300, 560));
		await page.mouse.down();
		await page.mouse.move(...await at(360, 560), { steps: 6 });
		await page.mouse.up();
		await page.waitForTimeout(4000);
		assert.equal(sent.length, 1, 'a stroke on paint that came with it is sent once');
		const there = (await things()).find(({ type }) => type === 'image');
		assert.notEqual(there.src, before.find(({ type }) => type === 'image').src, 'its picture belongs to this board now');
		await store((board, { x, y }) => board.setViewport({ x: x - 400, y: y - 200, zoom: 1 }), there);
		await until(() => page.locator('.whiteboard-stage canvas').first().evaluate((element) => [...element.getContext('2d').getImageData(440, 240, 1, 1).data.slice(0, 3)].join()), '0,102,255', 'and is seen');
		await page.locator('[data-wb-action=backup-file]').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"hello":1}') });
		await page.locator('.wb-notice').getByText("This file isn't a backup of a whiteboard.").waitFor();

		// Who leaves while the pictures are on their way is told so, wherever they are by then.
		await wipe();
		await page.route('**/images', async (route) => { await new Promise((resolve) => setTimeout(resolve, 3000)); await route.continue().catch(() => {}); });
		await page.locator('[data-wb-action=backup-file]').setInputFiles({ name: file.name, mimeType: 'application/json', buffer: file.data });
		await page.locator('.wb-notice').getByText('Loading the backup').waitFor();
		await openWorkspace(page, { ...WORKSPACES.chat, channel: 'second' });
		await page.locator('.w-toast').getByText(/The backup was not loaded, because you left the board/).waitFor();
		await app.picture(page, 'whiteboard-left');
		await page.unroute('**/images');
		await openWorkspace(page, { ...WORKSPACES.whiteboard, channel: 'second' });
		await board();
		await until(things, [], 'nothing of it came onto the board');
	});

	await check('on a phone the menu fits', async () => {
		await page.setViewportSize({ width: 360, height: 640 });
		await page.waitForTimeout(500);
		await app.picture(page, 'whiteboard-files-360-closed');
		await page.locator('[data-wb-action=files]').click();
		await page.getByRole('menuitem', { name: /Load a backup/ }).waitFor();
		await page.waitForTimeout(400);
		await app.picture(page, 'whiteboard-files-360');
	});

	assert.deepEqual(wrong, []);
	console.log('PASS whiteboard files');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
