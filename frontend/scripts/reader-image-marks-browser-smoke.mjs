// The Reader's picture marks in headful Chromium: draw, undo, redo, note, erase and reload.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'wabi-reader-marks-'));
const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="380"><rect width="600" height="380" fill="#ddd"/></svg>');
const entry = `import '${appPage}'; import { mount } from 'svelte'; import { initI18n } from '/src/lib/i18n/index.ts'; import Marks from '/src/lib/components/ReaderImageAnnotator.svelte'; import '/src/styles/styles.css';
initI18n();
mount(Marks, { target: document.querySelector('#app'), props: { image: { url: ${JSON.stringify(picture)}, alt: 'Grey card', width: 600, height: 380, digest: 'fixture-digest' }, pageIndex: 0, documentKey: 'fixture' } });`;
let vite, browser;
try {
	vite = await createServer({
		root, configFile: false, cacheDir: join(scratch, 'vite-cache'), resolve: { alias: { $lib: join(root, 'src/lib') } },
		server: { host: '127.0.0.1', port: 0, open: false },
		plugins: [{
			name: 'reader-marks', enforce: 'pre',
			resolveId(id) { if (id === '/__marks.js') return '\0marks'; if (id === '$app/environment') return '\0environment'; },
			load(id) { if (id === '\0marks') return entry; if (id === '\0environment') return 'export const browser=true,dev=true,building=false;'; },
			configureServer(server) {
				server.middlewares.use((req, res, next) => {
					if (req.url?.split('?')[0] !== '/') return next();
					res.setHeader('Content-Type', 'text/html');
					res.end('<!doctype html><title>Reader marks</title><div id="app"></div><script type="module" src="/__marks.js"></script>');
				});
			}
		}, svelte({ configFile: false })]
	});
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const page = await browser.newPage({ viewport: { width: 900, height: 620 } });
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	const url = `http://127.0.0.1:${vite.httpServer.address().port}/`;
	const mode = (name) => page.locator('.annotation-tools').getByText(name, { exact: true }).click();
	const strokes = page.locator('.annotation-image-wrap svg path');
	const count = async (locator, expected, message) => {
		await page.waitForTimeout(80);
		assert.equal(await locator.count(), expected, message);
	};
	const open = async () => { await page.goto(url); await page.locator('.annotation-image-wrap svg').waitFor(); };
	const draw = async (y) => {
		const box = await page.locator('.annotation-image-wrap').boundingBox();
		await page.mouse.move(box.x + 80, box.y + y);
		await page.mouse.down();
		await page.mouse.move(box.x + 300, box.y + y + 20, { steps: 6 });
		await page.mouse.up();
	};
	await open();
	await mode('Pen');
	await draw(80);
	await count(strokes, 1, 'a pen stroke stays on the picture');
	await mode('Highlight');
	await draw(180);
	await count(strokes, 2, 'a highlight joins it');
	await page.getByRole('button', { name: 'Undo' }).click();
	await count(strokes, 1, 'undo takes the last mark away');
	await page.getByRole('button', { name: 'Redo' }).click();
	await count(strokes, 2, 'redo brings it back');
	await mode('Text note');
	await page.locator('.annotation-image-wrap svg').click({ position: { x: 60, y: 300 } });
	await page.getByRole('dialog').getByRole('textbox').fill('Check the glaze');
	await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
	await page.locator('.annotation-image-wrap svg text', { hasText: 'Check the glaze' }).waitFor();
	await open();
	await count(strokes, 2, 'marks are still there after a reload');
	await mode('Erase');
	await page.locator('.annotation-tools').getByRole('button', { name: /1$/ }).click();
	await count(strokes, 1, 'erase removes the chosen mark');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ status: 'passed', checks: ['pen and highlight', 'undo and redo', 'text note', 'reload', 'erase'] }));
} finally {
	await browser?.close();
	await vite?.close();
}
