// The small things of a board, each as a person meets it: the arrow over a handle, a click with the eraser, Escape while
// a layer gets a name, a picture that is still uploading when another board is opened, formulas in their own letters,
// and the marks on a shared screen that are wiped. All of them are tried, and what is wrong is said at the end.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const wrong = [];
const check = async (name, run) => {
	try {
		await run();
		console.log(`ok ${name}`);
	} catch (error) {
		console.log(`WRONG ${name}: ${String(error.message).split('\n')[0]}`);
		wrong.push(name);
	}
};
const until = async (look, wanted, message) => {
	let last;
	for (let attempt = 0; attempt < 80; attempt++) {
		last = await look();
		if (JSON.stringify(last) === JSON.stringify(wanted)) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.deepEqual(last, wanted, message);
};

try {
	const owner = await app.api.register('owner_fixture');
	const second = await app.api('/channels', { token: owner.token, body: { name: 'second', channel_type: 'text' } });
	assert.equal(second.status, 200, 'a second channel');
	const page = await app.tab(await app.device({ deviceScaleFactor: 1 }), owner);
	await skipOwnerSetup(page);
	const board = async () => {
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
	};
	await openWorkspace(page, WORKSPACES.whiteboard);
	await board();
	const store = (run, argument) => page.evaluate(`(async () => { const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts'); return (${run})(boardStore, ${JSON.stringify(argument)}); })()`);
	const things = () => store((board) => board.getSnapshotDocument().elements.map(({ id }) => id).sort());
	const tool = (name) => page.locator(`.wb-rail button[aria-label="${name}"]`).click();
	const canvas = page.locator('.whiteboard-stage canvas').last();
	const at = async (x, y) => { const box = await canvas.boundingBox(); return [box.x + x, box.y + y]; };
	/** A box of 160 by 100 there, on the layer that is drawn on. */
	const rect = (id, x, y) => store((board, [id, x, y]) => {
		const { viewport, activeLayerId } = board.getSnapshotDocument();
		board.addElement({ id, type: 'rect', x: viewport.x + x, y: viewport.y + y, width: 160, height: 100, rotation: 0, zIndex: 1, layerId: activeLayerId, opacity: 1, strokeColor: '#cc0000', strokeWidth: 3, fillColor: '#ffcccc', createdBy: '', updatedAt: Date.now(), locked: false, borderRadius: 0 });
	}, [id, x, y]);

	await check('the arrow over a handle points the way it is pulled', async () => {
		await rect('box', 420, 200);
		await tool('Select');
		await page.mouse.click(...await at(500, 250));
		const over = async (x, y) => {
			await page.mouse.move(...await at(x, y), { steps: 2 });
			await page.waitForTimeout(60);
			return canvas.evaluate((element) => getComputedStyle(element).cursor);
		};
		const seen = {};
		for (const [name, x, y] of [['nw', 420, 200], ['n', 500, 200], ['ne', 580, 200], ['e', 580, 250], ['se', 580, 300], ['s', 500, 300], ['sw', 420, 300], ['w', 420, 250]]) seen[name] = await over(x, y);
		assert.deepEqual(seen, { nw: 'nwse-resize', n: 'ns-resize', ne: 'nesw-resize', e: 'ew-resize', se: 'nwse-resize', s: 'ns-resize', sw: 'nesw-resize', w: 'ew-resize' });
	});

	await check('one click with the eraser erases, but nothing that is hidden', async () => {
		const layer = await store((board) => board.addLayer({ name: 'Hidden', kind: 'content', visible: true, locked: false, opacity: 1, order: 5 }).id);
		const first = await store((board) => board.getSnapshotDocument().activeLayerId);
		await store((board, id) => board.setActiveLayerId(id), layer);
		await rect('hidden', 420, 200);
		await store((board, [layer, first]) => { board.setLayerVisible(layer, false); board.setActiveLayerId(first); }, [layer, first]);
		await tool('Eraser');
		await page.mouse.click(...await at(500, 250));
		await until(things, ['hidden'], 'what is seen is gone, what is hidden is still there');
		await store((board, id) => { board.deleteElements(['hidden']); board.deleteLayer(id); }, layer);
	});

	await check('Escape leaves the name of a layer as it was', async () => {
		await page.evaluate(async () => { (await import('/src/lib/layoutStore.ts')).layoutStore.openRightPanel('whiteboard-layers'); });
		const name = page.locator('.layer-panel .layer-name-btn').first(), before = (await name.textContent()).trim();
		await name.dblclick();
		await page.locator('.layer-name-input').fill('Something else');
		await page.keyboard.press('Escape');
		await page.locator('.layer-name-input').waitFor({ state: 'detached' });
		await page.waitForTimeout(200);
		assert.equal((await name.textContent()).trim(), before);
		await name.dblclick();
		await page.locator('.layer-name-input').fill('Sketch');
		await page.keyboard.press('Enter');
		await until(async () => (await name.textContent()).trim(), 'Sketch', 'Enter keeps it');
	});

	await check('formulas are drawn in their own letters', async () => {
		const drawn = (latex) => page.evaluate(async (latex) => {
			const { renderMathToCanvas } = await import('/src/lib/whiteboard/mathRender.ts');
			const all = Object.assign(document.createElement('canvas'), { width: 80, height: 80 }), context = all.getContext('2d', { willReadFrequently: true });
			for (let round = 0; round < 15; round++) {
				context.clearRect(0, 0, 80, 80);
				renderMathToCanvas(context, latex, 5, 5, 40, '#000000', 1);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			return [...context.getImageData(0, 0, 80, 80).data].filter((_, n) => n % 4 === 3).map((ink) => ink > 128 ? 1 : 0).join('');
		}, latex);
		const [script, fraktur] = [await drawn('\\mathcal{A}'), await drawn('\\mathfrak{A}')];
		assert.ok(script.includes('1') && fraktur.includes('1'), 'both are there');
		// Without their fonts both are the same plain A.
		assert.notEqual(script, fraktur, 'a script A and a Fraktur A look different');
	});

	const wipe = () => store((board) => { board.setViewport({ x: 0, y: 0, zoom: 1 }); board.selectAll(); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });
	/** What the board shows from there on, `count` pixels to the right, each as its red, green and blue. */
	const pixels = (x, y, count) => page.locator('.whiteboard-stage canvas').first().evaluate((element, [x, y, count]) => {
		const { data } = element.getContext('2d').getImageData(x, y, count, 1);
		return Array.from({ length: count }, (_, n) => [...data.slice(n * 4, n * 4 + 3)].join());
	}, [x, y, count]);

	await check('what is zoomed in is sharp', async () => {
		await wipe();
		await rect('edge', 100, 50);
		await store((board) => board.setViewport({ x: 0, y: 0, zoom: 4 }));
		await page.waitForTimeout(600);
		// From the paper over the 12 pixels of the line into the box: two edges, each at most one pixel in between.
		const row = await pixels(380, 400, 60), colors = row.filter((color, n) => color !== row[n - 1]);
		await app.picture(page, 'whiteboard-zoomed');
		assert.ok(row.includes('204,0,0') && colors.length <= 5, `sharp edges: ${colors.join(' ')}`);
	});

	await check('two things far from each other are both there', async () => {
		await wipe();
		await rect('here', 400, 200);
		await rect('there', 24400, 20200);
		const seen = async (x, y) => {
			await store((board, at) => board.setViewport({ ...at, zoom: 1 }), { x, y });
			await page.waitForTimeout(400);
			return (await pixels(480, 250, 1))[0];
		};
		assert.deepEqual([await seen(0, 0), await seen(24000, 20000)], ['255,204,204', '255,204,204']);
		await wipe();
	});

	await check('a board with many formulas is drawn once, not for ever', async () => {
		await store((board) => {
			const { viewport, activeLayerId } = board.getSnapshotDocument();
			for (let n = 0; n < 60; n++) board.addElement({ id: `formula ${n}`, type: 'math', x: viewport.x + 320 + n % 10 * 60, y: viewport.y + 100 + Math.floor(n / 10) * 40, width: 40, height: 24, rotation: 0, zIndex: 1, layerId: activeLayerId, opacity: 1, strokeColor: '#111111', strokeWidth: 1, fillColor: 'transparent', createdBy: '', updatedAt: Date.now(), locked: false, latex: `x_{${n}}`, fontSize: 18 });
		});
		await page.waitForTimeout(4000);
		const count = () => page.evaluate(async () => (await import('/src/lib/whiteboard/pictureEpoch.ts')).getPictureEpoch());
		const before = await count();
		await page.waitForTimeout(1500);
		assert.equal(await count() - before, 0, 'pictures that were loaded again');
		await app.picture(page, 'whiteboard-formulas');
		await store((board) => { board.selectAll(); board.deleteElements(board.getSnapshotDocument().elements.map(({ id }) => id)); });
	});

	await check('a picture lands on the board it was dropped on, once', async () => {
		let arrived, go;
		const asked = new Promise((resolve) => (arrived = resolve)), later = new Promise((resolve) => (go = resolve));
		await page.route('**/api/whiteboard/boards/*/images', async (route) => { arrived(); await later; await route.continue(); });
		const pictures = () => store((board) => board.getSnapshotDocument().elements.filter(({ type }) => type === 'image').length);
		const channel = async (name) => {
			await page.getByRole('button', { name: new RegExp(name) }).first().click();
			await page.waitForTimeout(500);
			if (!(await page.locator('.whiteboard-stage').isVisible())) await openWorkspace(page, { ...WORKSPACES.whiteboard, channel: name });
			await board();
		};
		await page.locator('.whiteboard-hidden-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PICTURE });
		await asked;
		await channel('second');
		const answer = page.waitForResponse('**/api/whiteboard/boards/*/images');
		go();
		await answer;
		await page.waitForTimeout(1000);
		assert.equal(await pictures(), 0, 'nothing on the other board');
		await channel('general');
		await until(pictures, 1, 'and one on its own');
		await page.waitForTimeout(1500);
		assert.equal(await pictures(), 1, 'still one');
	});

	await check('marks on a shared screen that are wiped are gone at once', async () => {
		const ink = await page.evaluate(async () => {
			const { overlay } = await import('/src/lib/components/PresenterOverlayMarks.fixture.svelte');
			const target = document.body.appendChild(document.createElement('div'));
			target.style.cssText = 'position:fixed;inset:0 auto auto 0;width:200px;height:120px;z-index:9999';
			const mark = { id: 'mark', type: 'stroke', x: 20, y: 20, width: 100, height: 60, rotation: 0, zIndex: 1, layerId: '', opacity: 1, strokeColor: '#ff0000', strokeWidth: 6, fillColor: 'transparent', createdBy: '', updatedAt: 1, locked: false, points: [{ x: 20, y: 20, pressure: 1 }, { x: 120, y: 80, pressure: 1 }] };
			const marks = overlay(target, { elements: [mark], enabled: true });
			const seen = async () => {
				await new Promise((resolve) => setTimeout(resolve, 400));
				const all = target.querySelector('canvas');
				return all.getContext('2d').getImageData(0, 0, all.width, all.height).data.some((part) => part > 0);
			};
			const before = await seen();
			marks.show([]);
			const after = await seen();
			marks.stop();
			target.remove();
			return { before, after };
		});
		assert.deepEqual(ink, { before: true, after: false });
	});

	assert.deepEqual(wrong, []);
	console.log('PASS whiteboard small things');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
