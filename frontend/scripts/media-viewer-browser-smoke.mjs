// The picture viewer, driven by a real pointer and keyboard in headful Chromium: moving along a set
// changes the picture and not only the count, zoom and drag, the menu's own Esc, and every way out.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-media-viewer-');
const picture = (color, width, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;
const pictures = { '/one.svg': picture('teal', 640, 400), '/two.svg': picture('brown', 300, 500), '/three.svg': picture('gray', 500, 500) };
const entry = `
import '${appPage}';
import { mount } from 'svelte';
import Viewer from '/src/lib/components/ImageLightbox.svelte';
const opener = document.querySelector('#open');
let viewer;
opener.onclick = () => {
	const props = { imageUrl: '/two.svg', gallery: ['/one.svg', '/two.svg', '/three.svg'], nameOf: (url) => url === '/two.svg' ? 'Kiln at dusk.png' : null,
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
		server.middlewares.use((request, response, next) => {
			if (pictures[request.url]) { response.setHeader('Content-Type', 'image/svg+xml'); return response.end(pictures[request.url]); }
			if (request.url !== '/viewer') return next();
			response.setHeader('Content-Type', 'text/html');
			response.end('<!doctype html><html><body><button id="open">Open</button><script type="module" src="/viewer-entry.js"></script></body></html>');
		});
	}
};

let browser, vite;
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

	await page.keyboard.press('+'); await page.waitForTimeout(250);
	assert.ok(await scale() > 1.2, 'plus zooms in');
	const before = await image.boundingBox();
	await page.mouse.move(500, 400); await page.mouse.down(); await page.mouse.move(560, 430, { steps: 4 }); await page.mouse.up();
	const after = await image.boundingBox();
	assert.ok(Math.abs(after.x - before.x - 60) < 2 && Math.abs(after.y - before.y - 30) < 2, 'a zoomed picture follows the pointer');
	assert.equal(await viewer.count(), 1, 'dragging does not close the viewer');
	await page.keyboard.press('0'); await page.waitForTimeout(250);
	assert.ok(Math.abs(await scale() - 1) < 0.01, 'zero puts the zoom back');
	assert.ok(Math.abs((await image.boundingBox()).x + (await image.boundingBox()).width / 2 - 500) < 2, 'and the picture in the middle');

	await viewer.getByRole('button', { name: 'More actions', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Copy image link', exact: true }).waitFor();
	await page.keyboard.press('Escape');
	await page.getByRole('menuitem').first().waitFor({ state: 'detached' });
	assert.equal(await viewer.count(), 1, 'Esc closes the open menu first');
	await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
	assert.equal(await page.evaluate(() => document.activeElement?.id), 'open', 'focus goes back to what opened it');

	await open(); await page.mouse.click(120, 700); await viewer.waitFor({ state: 'detached' });
	await open(); await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
	assert.equal(await page.evaluate(() => window.timesClosed), 3);

	await page.setViewportSize({ width: 390, height: 844 }); await open();
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll at phone width');
	assert.ok(await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).isVisible());
	assert.deepEqual(errors, []);
	console.log('PASS media viewer: arrows change the picture, zoom and drag, menu Esc, three ways out, phone width');
} finally {
	await browser?.close();
	await vite?.close();
	await rm(scratch, { recursive: true, force: true });
}
