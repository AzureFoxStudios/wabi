// Desktop app: new game screenshots go into one album. In the real app with an empty server and a
// made-up account; the folder and its pictures are pretended (src-tauri/src/game_screenshots.rs has
// tests of its own). In a browser the panel is not offered.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

function nativeBridge() {
	const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
	const native = (window.pretended = { chosen: null, pictures: [{ name: 'last-year.png', size: 70, modified: 1_700_000_000_000 }] });
	let id = 0;
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
		transformCallback: () => ++id, unregisterCallback() {}, convertFileSrc: (path) => path,
		async invoke(command, args) {
			if (command === 'game_screenshots_folders') return { chosen: native.chosen, found: [{ game: 'FINAL FANTASY XIV', path: '/home/someone/ffxiv/screenshots' }] };
			if (command === 'game_screenshots_use') return (native.chosen = args.path);
			if (command === 'game_screenshots_new') return native.pictures.filter((one) => one.modified > args.since);
			if (command === 'game_screenshots_read') return Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)).buffer;
			if (command === 'plugin:window|is_focused') return true;
			if (command.startsWith('plugin:window|is_')) return false;
			if (command === 'plugin:event|listen') return ++id;
			return null;
		}
	};
	window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

const app = await startApp(chromium);
const { api } = app;
const WIDE = { viewport: { width: 1440, height: 900 } };
const media = async (page) => { await page.getByRole('button', { name: /pictures/ }).first().click(); await openWorkspace(page, WORKSPACES.media); };
const ok = (what) => console.log(`ok  ${what}`);
try {
	const owner = await api.register('owner_fixture');
	await api('/server-center/reception/complete', { token: owner.token, body: {} });
	const room = (await api('/channels', { token: owner.token, body: { name: 'pictures', channel_type: 'text' } })).body.id;
	for (const name of ['Raid night', 'Holiday']) assert.ok((await api('/albums', { token: owner.token, body: { scopeType: 'channel', scopeId: room, name } })).status < 300);

	const browser = await app.tab(await app.device(WIDE), owner);
	await media(browser);
	await browser.locator('.items-section').waitFor();
	assert.equal(await browser.getByTestId('game-screenshots').count(), 0);
	ok('a browser does not offer it');

	const context = await app.device(WIDE);
	await context.addInitScript(nativeBridge);
	const page = await app.tab(context, owner);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await media(page);
	const album = (name) => page.locator('.album-card', { hasText: name }).first();
	const open = async (name) => { await album(name).click(); await page.locator('.items-header', { hasText: name }).waitFor(); await page.keyboard.press('Escape'); };
	await open('Raid night');
	const panel = page.getByTestId('game-screenshots');
	await panel.locator('summary').click();
	assert.ok(await panel.getByRole('button', { name: 'Send new screenshots here' }).isDisabled(), 'a folder comes first');
	await panel.getByRole('button', { name: 'Use the FINAL FANTASY XIV folder' }).click();
	await panel.getByText('/home/someone/ffxiv/screenshots').waitFor();
	await app.picture(page, 'game-screenshots-folder');
	await panel.getByRole('button', { name: 'Send new screenshots here' }).click();
	await panel.getByText('None sent yet').waitFor();
	await page.evaluate(() => window.pretended.pictures.push({ name: 'victory.png', size: 70, modified: Date.now() + 1000 }));
	await panel.getByText('1 sent since Wabi started').waitFor({ timeout: 40_000 });
	await app.picture(page, 'game-screenshots-on');
	const albums = (await api(`/albums?scopeType=channel&scopeId=${room}`, { token: owner.token, method: 'GET' })).body.albums;
	const raid = albums.find((one) => one.name === 'Raid night').id;
	const items = async () => (await api(`/albums/${raid}/items`, { token: owner.token, method: 'GET' })).body.items.map((item) => item.attachment_name);
	assert.deepEqual(await items(), ['victory.png']);
	ok('a new screenshot goes into the album, the one from last year does not');

	await open('Holiday');
	if (!(await panel.getAttribute('open') === '')) await panel.locator('summary').click();
	await panel.getByText('They go to the album Raid night now').waitFor();
	ok('another album says where they go');
	await open('Raid night');
	await panel.getByRole('button', { name: 'Stop sending' }).click();
	await page.evaluate(() => window.pretended.pictures.push({ name: 'later.png', size: 70, modified: Date.now() + 5000 }));
	await page.waitForTimeout(17_000);
	assert.deepEqual(await items(), ['victory.png']);
	ok('after Stop nothing more is sent');
	assert.deepEqual(errors, []);
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
