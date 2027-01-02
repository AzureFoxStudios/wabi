// The desktop titlebar and its Wabi menu, driven with a real pointer (press, wait, release) and a
// keyboard. scripts/desktop-shell-native-smoke.mjs calls element.click(), which never moves focus,
// so it could not see the menu closing itself between press and release: every row was dead to a mouse.
// Synthetic native commands; this does not certify a packaged app.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = `import '${appPage}'; import { mount } from 'svelte'; import Titlebar from '/src/lib/components/DesktopTitlebar.svelte';
mount(Titlebar, { target: document.querySelector('#fixture') }); window.fixtureReady = true;`;
const plugin = {
	name: 'desktop-titlebar-fixture', enforce: 'pre',
	resolveId(id, importer) {
		if (id === '/__titlebar_entry.js') return '\0titlebar-entry';
		if (id === '$app/environment') return '\0titlebar-env';
		if (id === '$app/navigation') return '\0titlebar-navigation';
		if (id === './api' && importer?.endsWith('/savedServerActions.ts')) return '\0titlebar-metadata';
	},
	load(id) {
		if (id === '\0titlebar-entry') return entry;
		if (id === '\0titlebar-env') return 'export const browser = true, dev = true, building = false;';
		if (id === '\0titlebar-navigation') return 'export async function goto(url) { location.assign(url); }';
		if (id === '\0titlebar-metadata') return 'export const getPublicFrontendAppMetadata = async () => null; export const getLaunchPageConfigFrom = async () => null;';
	},
	configureServer(server) {
		server.middlewares.use((request, response, next) => {
			const path = request.url.split('?')[0];
			if (['/', '/host', '/join'].includes(path)) {
				response.setHeader('content-type', 'text/html');
				response.end('<!doctype html><html lang="en"><body><div id="fixture"></div><main id="app" style="position:fixed;inset:60px 0 0;">page</main><script type="module" src="/__titlebar_entry.js"></script></body></html>');
			} else next();
		});
	}
};

function nativeBridge() {
	const calls = (window.nativeCalls = []);
	let zoom = 1, quitOnClose = false, id = 0;
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
		transformCallback: () => ++id, unregisterCallback() {}, convertFileSrc: path => path,
		async invoke(command, args) {
			calls.push([command, args?.action ?? args?.quitOnClose ?? null]);
			if (command === 'desktop_action') return args.action === 'zoom-in' ? (zoom += 0.1) : args.action === 'zoom-reset' ? (zoom = 1) : zoom;
			if (command === 'desktop_close_behavior') return typeof args?.quitOnClose === 'boolean' ? (quitOnClose = args.quitOnClose) : quitOnClose;
			if (command === 'desktop_update') return args.action === 'check' ? { version: '9.9.9' } : false;
			if (command === 'plugin:app|version') return '0.8.0';
			if (command === 'get_platform') return 'linux';
			if (command === 'host_status') return { hasCommunity: location.search === '?hosts' };
			if (command === 'plugin:window|is_focused') return true;
			if (command.startsWith('plugin:window|is_')) return false;
			if (command === 'plugin:event|listen') return ++id;
			return null;
		}
	};
	window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

let vite, browser;
try {
	vite = await createServer({ root, configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0 }, plugins: [plugin, svelte()] });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
	page.setDefaultTimeout(8000);
	const pageErrors = [];
	page.on('pageerror', error => pageErrors.push(error.message));
	await page.addInitScript(nativeBridge);
	await page.addInitScript(() => {
		const server = (url, name, lastConnectedAt) => ({ url, localAlias: name, folderId: null, order: 0, firstConnectedAt: 1, lastConnectedAt, lastUsername: null, lastDbUserId: null, hasRegisteredSession: false, hasGuestSession: false });
		localStorage.setItem('wabi.savedServers.v1', JSON.stringify({ folders: [], entries: [server('https://one.example', 'First place', 2), server('https://two.example', 'Second place', 1)] }));
	});
	const open = async path => {
		await page.goto(origin + path);
		await page.waitForFunction(() => window.fixtureReady && document.querySelector('.desktop-titlebar'), null, { timeout: 60000 });
	};
	const menuButton = page.getByRole('button', { name: 'Wabi menu' });
	const menu = page.locator('.desktop-app-menu');
	const row = text => menu.locator('.desktop-menu-item', { hasText: text });
	// Playwright's click() presses and releases in one go; people do not.
	const press = async target => {
		const box = await target.boundingBox();
		assert.ok(box, 'the control is on screen');
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.waitForTimeout(90);
		await page.mouse.up();
		await page.waitForTimeout(60);
	};
	const calls = name => page.evaluate(name => window.nativeCalls.filter(([command]) => command === name).map(([, value]) => value), name);

	await open('/');
	assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.desktop-titlebar')).backgroundImage), 'none', 'flat chrome');

	// 1. A shell that shows its own list gets the request once, and the titlebar adds no second list.
	await page.evaluate(() => {
		window.shellOpened = 0;
		window.shell = event => { event.preventDefault(); window.shellOpened++; };
		window.addEventListener('wabi:open-server-switcher', window.shell);
	});
	await press(menuButton);
	// The menu puts focus on its first row, so a press on any other row moves focus. With no saved
	// server above it "All servers" is that first row, and this check would prove nothing.
	assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /First place/);
	await press(row('All servers'));
	assert.equal(await page.evaluate(() => window.shellOpened), 1, 'a real press on All servers reaches the community shell');
	assert.equal(await menu.count(), 0, 'choosing a row closes the menu');
	assert.equal(await page.locator('.switcher-panel').count(), 0, 'the shell owns the list when it answers');

	// 2. With no shell to answer (signed out, hosting, Server Center) the titlebar shows the list itself.
	await page.evaluate(() => window.removeEventListener('wabi:open-server-switcher', window.shell));
	await press(menuButton);
	await press(row('All servers'));
	const list = page.getByRole('dialog').filter({ has: page.locator('.switcher-list') });
	await list.waitFor();
	const [bar, panel] = await Promise.all([page.locator('.desktop-titlebar').boundingBox(), list.boundingBox()]);
	assert.ok(panel.y >= bar.y + bar.height - 1, 'the list hangs below the titlebar');
	// The row says "Join or create", so both are there at once, above the servers.
	const address = list.getByLabel('Address or invitation link');
	await page.waitForFunction(() => document.activeElement?.matches('.switcher-start input'));
	const make = list.getByRole('link', { name: 'Make a place for your friends' });
	await make.waitFor();
	assert.equal(await make.getAttribute('href'), '/host');
	const first = await list.locator('.switcher-row').first().boundingBox();
	for (const part of [address, make]) { const box = await part.boundingBox(); assert.ok(box.y + box.height <= first.y, 'above the servers'); }
	assert.equal(await list.getByRole('button', { name: 'Add server' }).count(), 0, 'one way to add, not two');
	if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: `${process.env.WABI_SMOKE_SHOTS}/all-servers-alone.png` });
	await address.fill('that is no address');
	await address.press('Enter');
	await list.getByRole('alert').waitFor();
	await page.keyboard.press('Escape');
	await list.waitFor({ state: 'detached' });
	await press(menuButton);
	await press(row('All servers'));
	await list.waitFor();
	await page.mouse.click(900, 500);
	await list.waitFor({ state: 'detached' });
	// Whoever has a place on this computer already gets that one.
	await open('/?hosts');
	await press(menuButton);
	await press(row('All servers'));
	await list.getByRole('link', { name: 'My communities' }).waitFor();
	await page.keyboard.press('Escape');
	await list.waitFor({ state: 'detached' });

	// 3. Every other kind of row answers a real press too.
	await press(menuButton);
	await press(row('Fullscreen'));
	assert.deepEqual((await calls('desktop_action')).filter(action => action === 'fullscreen'), ['fullscreen']);
	await press(menuButton);
	await press(menu.getByRole('button', { name: 'Zoom in' }));
	assert.equal(await menu.locator('.desktop-zoom-value').textContent(), '110%');
	assert.equal(await menu.count(), 1, 'zoom keeps the menu open');
	await press(row('Pin server rail'));
	assert.equal(await page.evaluate(() => localStorage.getItem('wabi.desktop.serverRailPinned')), 'true');
	await press(row('Quit when window is closed'));
	assert.equal((await calls('desktop_close_behavior')).at(-1), true);
	await press(row('Check for updates'));
	await row('Install version 9.9.9').waitFor();

	// 4. It still closes when you press elsewhere, move focus away, or press Escape.
	await page.mouse.click(900, 500);
	await menu.waitFor({ state: 'detached' });
	await press(menuButton);
	await page.evaluate(() => { const other = document.createElement('button'); other.id = 'other'; document.querySelector('#app').append(other); other.focus(); });
	await menu.waitFor({ state: 'detached' });
	await menuButton.focus();
	await page.keyboard.press('Enter');
	await menu.waitFor();
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Escape');
	await menu.waitFor({ state: 'detached' });
	assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Wabi menu', 'Escape returns focus to the menu button');

	// 5. On the page for invitations a second invitation takes the place of the first. Only what stands
	// behind "#" differs, which loads nothing by itself, and the page reads its invitation when it loads.
	const invitation = digit => `https://friends.example.org/join#invite=${digit.repeat(64)}`;
	await open(`/join#ticket=${encodeURIComponent(invitation('1'))}`);
	await page.evaluate(() => { window.firstInvitation = true; });
	await press(menuButton);
	await press(row('All servers'));
	await list.getByLabel('Address or invitation link').fill(invitation('2').replace('https://', ''));
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => window.fixtureReady && !window.firstInvitation);
	assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('ticket'), invitation('2'));

	assert.deepEqual(pageErrors, []);
	console.log('Desktop titlebar: a real press works on every kind of row, and All servers opens with or without a community shell.');
} finally {
	await browser?.close();
	await vite?.close();
}
