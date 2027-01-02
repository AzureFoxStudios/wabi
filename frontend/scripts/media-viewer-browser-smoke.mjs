// The picture viewer, driven by a real pointer and keyboard in headful Chromium: moving along a set
// changes the picture and not only the count, zoom by keys, wheel, double click and two fingers, drag, the small copy
// before the picture, the menu's own Esc, and every way out.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-media-viewer-');
const picture = (color, width, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;
const pictures = { '/one.svg': picture('teal', 640, 400), '/two.svg': picture('brown', 300, 500), '/three.svg': picture('gray', 500, 500), '/large.svg': picture('navy', 2400, 1200), '/large-small.svg': picture('navy', 960, 480), '/medium.svg': picture('olive', 1300, 650), '/medium-small.svg': picture('olive', 960, 480), '/wide.svg': picture('purple', 2600, 1300), '/wide-small.svg': picture('purple', 1280, 640) };
/** Nobody gets the large one before this is called. */
let letGo;
const held = new Promise((done) => { letGo = done; });
const entry = `
import '${appPage}';
import { mount } from 'svelte';
import Viewer from '/src/lib/components/ImageLightbox.svelte';
const opener = document.querySelector('#open');
let viewer;
opener.onclick = () => {
	const props = window.only?.startsWith('data:') ? { imageUrl: window.only, nameOf: () => 'My day', onClose: () => import('svelte').then(({ unmount }) => unmount(viewer)) }
		: window.only ? { imageUrl: '/' + window.only + '.svg', smallOf: () => '/' + window.only + '-small.svg', weightOf: () => window.only === 'medium' ? 2048 : null, onClose: () => import('svelte').then(({ unmount }) => unmount(viewer)) } : { imageUrl: '/two.svg', gallery: ['/one.svg', '/two.svg', '/three.svg'], nameOf: (url) => url === '/two.svg' ? 'Kiln at dusk.png' : null,
		onClose: () => { window.timesClosed = (window.timesClosed ?? 0) + 1; import('svelte').then(({ unmount }) => unmount(viewer)); } };
	viewer = mount(Viewer, { target: document.body, props });
};
window.ready = true;
`;
const plugin = {
	name: 'media-viewer-fixture',
	resolveId(id) { if (id === '/viewer-entry.js' || id === '$app/environment') return `\0${id}`; },
	load(id) {
		if (id === '\0/viewer-entry.js') return entry;
		if (id === '\0$app/environment') return 'export const browser = true, dev = true, building = false, version = "check";';
	},
	configureServer(server) {
		server.middlewares.use(async (request, response, next) => {
			if (request.url === '/large.svg') { asked += 1; await held; }
			if (pictures[request.url]) { response.setHeader('Content-Type', 'image/svg+xml'); response.setHeader('Cache-Control', 'private, no-store'); return response.end(pictures[request.url]); }
			if (request.url !== '/viewer') return next();
			response.setHeader('Content-Type', 'text/html');
			response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><button id="open">Open</button><script type="module" src="/viewer-entry.js"></script></body></html>');
		});
	}
};

let browser, vite, asked = 0;
try {
	vite = await createServer({ root, configFile: false, cacheDir: `${scratch}/vite-cache`, resolve: { alias: { $lib: `${root}src/lib` } }, plugins: [plugin, svelte({ configFile: false })], server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
	page.setDefaultTimeout(10_000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/viewer`);
	await page.waitForFunction(() => window.ready, null, { timeout: 90_000 });

	const image = page.locator('img').first();
	const shows = (url) => page.waitForFunction((want) => document.querySelector('img')?.getAttribute('src') === want, url);
	const scale = () => image.evaluate((node) => { const box = node.getBoundingClientRect(); return box.width / node.offsetWidth; });
	const open = async () => { await page.locator('#open').click(); await shows('/two.svg'); };

	await open();
	await page.keyboard.press('ArrowRight'); await shows('/three.svg');
	await page.keyboard.press('ArrowRight'); await shows('/one.svg');
	await page.getByRole('button', { name: 'Previous', exact: true }).click(); await shows('/three.svg');
	await page.getByRole('button', { name: 'Previous', exact: true }).click(); await shows('/two.svg');

	const viewer = page.getByRole('dialog', { name: 'Kiln at dusk.png', exact: true });
	await viewer.getByText('2 / 3 · 300 × 500', { exact: false }).waitFor();

	// So close that the picture is larger than the window on every side: a smaller one has no room to follow.
	for (let turn = 0; turn < 5; turn++) await page.keyboard.press('+');
	await page.waitForTimeout(250);
	assert.ok(await scale() > 3, 'plus zooms in');
	const before = await image.boundingBox();
	await page.mouse.move(500, 400); await page.mouse.down(); await page.mouse.move(560, 430, { steps: 4 }); await page.mouse.up();
	const after = await image.boundingBox();
	assert.ok(Math.abs(after.x - before.x - 60) < 2 && Math.abs(after.y - before.y - 30) < 2, 'a zoomed picture follows the pointer');
	assert.equal(await viewer.count(), 1, 'dragging does not close the viewer');
	await page.keyboard.press('0'); await page.waitForTimeout(250);
	assert.ok(Math.abs(await scale() - 1) < 0.01, 'zero puts the zoom back');
	assert.ok(Math.abs((await image.boundingBox()).x + (await image.boundingBox()).width / 2 - 500) < 2, 'and the picture in the middle');

	// The wheel goes closer to what is under the pointer, once the picture is larger than the window.
	const at = { x: 380, y: 300 };
	const under = async () => { const box = await image.boundingBox(); return { x: (at.x - box.x) / box.width, y: (at.y - box.y) / box.height }; };
	await page.mouse.move(at.x, at.y);
	for (let turn = 0; turn < 10; turn++) await page.mouse.wheel(0, -100);
	const [spot, near] = [await under(), await scale()];
	assert.ok(near > 3, 'the wheel zooms in');
	for (let turn = 0; turn < 3; turn++) await page.mouse.wheel(0, -100);
	const closer = await under();
	assert.ok(await scale() > near * 1.2, 'and further in');
	assert.ok(Math.abs(closer.x - spot.x) < 0.005 && Math.abs(closer.y - spot.y) < 0.005, 'and the same place stays under the pointer');
	await page.mouse.dblclick(500, 400); await page.waitForTimeout(250);
	assert.ok(Math.abs(await scale() - 1) < 0.01, 'a double click shows it whole');
	await page.mouse.dblclick(500, 400); await page.waitForTimeout(250);
	assert.ok(await scale() > 2, 'and another one goes closer');
	await page.keyboard.press('ArrowRight'); await shows('/three.svg');
	assert.ok(Math.abs(await scale() - 1) < 0.01, 'the next picture is whole');
	await page.keyboard.press('ArrowLeft'); await shows('/two.svg');
	assert.equal(await viewer.count(), 1);

	await viewer.getByRole('button', { name: 'More actions', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Copy image link', exact: true }).waitFor();
	await page.keyboard.press('Escape');
	await page.getByRole('menuitem').first().waitFor({ state: 'detached' });
	assert.equal(await viewer.count(), 1, 'Esc closes the open menu first');
	await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
	assert.equal(await page.evaluate(() => document.activeElement?.id), 'open', 'focus goes back to what opened it');

	// Only a press beside the picture closes, not a drag across it, and the picture itself does not come along.
	await open();
	await page.evaluate(() => window.addEventListener('dragstart', (event) => { window.dragged = !event.defaultPrevented; }));
	await page.mouse.move(120, 700); await page.mouse.down(); await page.mouse.move(880, 300, { steps: 6 }); await page.mouse.up();
	await page.mouse.move(500, 400); await page.mouse.down(); await page.mouse.move(560, 460, { steps: 6 }); await page.mouse.up();
	await page.waitForTimeout(100);
	assert.deepEqual([await viewer.count(), await page.evaluate(() => !!window.dragged)], [1, false], 'a drag closes nothing and takes nothing');
	await page.mouse.click(120, 700); await viewer.waitFor({ state: 'detached' });
	await open(); await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
	assert.equal(await page.evaluate(() => window.timesClosed), 3);

	await page.setViewportSize({ width: 390, height: 844 }); await open();
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll at phone width');
	assert.ok(await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).isVisible());
	await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });

	// Two fingers, on a phone.
	const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
	phone.on('pageerror', (error) => errors.push(error.message));
	await phone.goto(page.url());
	await phone.waitForFunction(() => window.ready, null, { timeout: 90_000 });
	assert.equal(await phone.evaluate(() => innerWidth), 390, 'as wide as a phone');
	await phone.locator('#open').tap();
	const pinched = phone.locator('.viewer img');
	await phone.waitForFunction(() => document.querySelector('.viewer img')?.complete);
	const rest = await pinched.boundingBox(), middle = { x: rest.x + rest.width / 2, y: rest.y + rest.height / 2 };
	const line = await phone.context().newCDPSession(phone);
	const fingers = (type, by) => line.send('Input.dispatchTouchEvent', { type, touchPoints: by === null ? [] : [{ x: middle.x - by, y: middle.y, id: 0 }, { x: middle.x + by, y: middle.y, id: 1 }] });
	await fingers('touchStart', 30);
	for (const by of [45, 60, 75, 90]) await fingers('touchMove', by);
	await fingers('touchEnd', null);
	assert.ok(Math.abs((await pinched.boundingBox()).width / rest.width - 3) < 0.2, 'three times as far apart is three times as close');
	assert.equal(await phone.getByRole('dialog').count(), 1, 'two fingers do not close it');
	const taps = async () => { for (let tap = 0; tap < 2; tap++) await phone.touchscreen.tap(middle.x, middle.y); await phone.waitForTimeout(500); return (await pinched.boundingBox()).width / rest.width; };
	assert.ok(Math.abs(await taps() - 1) < 0.01, 'a double tap shows it whole');
	assert.ok(await taps() > 2, 'and another one goes closer');
	const small = await phone.locator('.viewer__acts :is(button, a)').evaluateAll((all) => all.map((one) => one.getBoundingClientRect()).filter((box) => box.width < 44 || box.height < 44).length);
	assert.equal(small, 0, 'everything in the bar is big enough for a finger');
	await phone.context().close();

	// The small copy stands there at once, and the picture takes exactly its place.
	await page.setViewportSize({ width: 1000, height: 760 });
	await page.evaluate(() => { window.only = 'large'; });
	await page.locator('#open').click(); await shows('/large-small.svg');
	// It has its width a moment after it has loaded.
	await page.waitForFunction(() => document.querySelector('.viewer img').style.width);
	await page.waitForTimeout(300);
	const standing = await image.boundingBox();
	assert.equal(await page.getByText('960 × 480', { exact: false }).count(), 0, 'the size of the small copy is nobody’s business');
	letGo();
	await page.getByText(`2400 × 1200 · ${pictures['/large.svg'].length} B`, { exact: false }).waitFor();
	const settled = await image.boundingBox();
	for (const side of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(standing[side] - settled[side]) < 1, `the picture takes the place of its small copy (${side})`);
	await page.waitForTimeout(300);
	assert.equal(asked, 1, 'the file comes over the line once');
	await page.keyboard.press('Escape'); await page.locator('.viewer').waitFor({ state: 'detached' });

	// A picture that is smaller than the window has its own size: blown up it would be blurred.
	await page.setViewportSize({ width: 1900, height: 1000 });
	await page.evaluate(() => { window.only = 'medium'; });
	await page.locator('#open').click();
	await page.getByText('1300 × 650', { exact: false }).waitFor();
	assert.ok(Math.abs((await image.boundingBox()).width - 1300) < 1, 'as large as it is');
	await page.getByText('2.0 KB', { exact: false }).waitFor();
	await page.keyboard.press('Escape'); await page.locator('.viewer').waitFor({ state: 'detached' });

	// Another program may have made a larger copy than Wabi does. The picture itself still comes.
	await page.evaluate(() => { window.only = 'wide'; });
	await page.locator('#open').click();
	await page.getByText('2600 × 1300', { exact: false }).waitFor();
	await page.keyboard.press('Escape'); await page.locator('.viewer').waitFor({ state: 'detached' });

	// The diary's pictures live on this device: their size is known without asking anybody.
	await page.evaluate((only) => { window.only = only; }, `data:image/svg+xml,${encodeURIComponent(pictures['/one.svg'])}`);
	await page.locator('#open').click();
	await page.getByText(`640 × 400 · ${pictures['/one.svg'].length} B`, { exact: false }).waitFor();
	assert.deepEqual(errors, []);
	console.log('PASS media viewer: arrows change the picture, zoom by keys, wheel, double click and two fingers, drag, small copy first, menu Esc, three ways out, phone width');
} finally {
	await browser?.close();
	await vite?.close();
	await rm(scratch, { recursive: true, force: true });
}
