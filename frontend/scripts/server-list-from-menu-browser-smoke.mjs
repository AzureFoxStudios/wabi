// "All servers · Join or create" in the desktop menu, in the real app with somebody signed in. The press has to
// show: also when the list stands there already, which used to change nothing at all.
// The titlebar itself is checked in desktop-titlebar-browser-smoke.mjs; here it is only its question to the app.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
try {
	const owner = await app.api.register('menu_owner');
	const page = await app.tab(await app.device(), owner);
	const ask = () => page.evaluate(() => dispatchEvent(new Event('wabi:open-server-switcher', { cancelable: true })));
	const list = page.locator('.switcher-panel'), dark = page.locator('.server-switcher-scrim');
	const address = list.getByLabel('Address or invitation link');
	const typing = () => page.waitForFunction(() => document.activeElement?.matches('.switcher-start input'));

	const still = () => list.evaluate(async (panel) => { await Promise.all(panel.getAnimations({ subtree: true }).map((one) => one.finished)); });

	// From the sidebar: the list alone, the page beside it stays as it is.
	const switcher = page.getByRole('button', { name: 'Switch server' });
	await switcher.click();
	await list.waitFor();
	assert.equal(await dark.count(), 0);
	assert.equal(await address.count(), 0);
	await list.getByRole('button', { name: 'Add server' }).waitFor();

	// From the menu, with the list standing there.
	assert.equal(await ask(), false, 'the app says that it shows the list');
	await dark.waitFor();
	await typing();
	assert.equal(await list.count(), 1, 'one list');
	await still();
	await app.picture(page, 'all-servers');
	// Once more, after looking at something else in the list: back to the top, and nothing typed is lost.
	await address.fill('wabi.exam');
	await list.getByRole('button', { name: 'Close saved servers' }).focus();
	await ask();
	await typing();
	assert.equal(await address.inputValue(), 'wabi.exam');

	await page.keyboard.press('Escape');
	await list.waitFor({ state: 'detached' });
	assert.equal(await dark.count(), 0);

	// The next time from the sidebar it is the plain list again.
	await switcher.click();
	await list.waitFor();
	assert.equal(await dark.count(), 0);
	assert.equal(await address.count(), 0);
	await page.keyboard.press('Escape');
	await list.waitFor({ state: 'detached' });

	// In the app on a computer, where a place can be made. From the menu with no list there; the dark part closes it.
	await page.evaluate(() => { window.__TAURI_INTERNALS__ = { invoke: async (command) => (command === 'get_platform' ? 'linux' : command === 'host_status' ? { hasCommunity: false } : null) }; });
	await ask();
	await typing();
	const make = list.getByRole('link', { name: 'Make a place for your friends' });
	await make.waitFor();
	assert.equal(await make.getAttribute('href'), '/host');
	await still();
	await app.picture(page, 'all-servers-app');
	await page.mouse.click(1000, 500);
	await list.waitFor({ state: 'detached' });

	// A window as narrow as a phone: the same on a sheet.
	await page.setViewportSize({ width: 390, height: 844 });
	await ask();
	await typing();
	await still();
	await app.picture(page, 'all-servers-narrow');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'nothing runs off the side');
	console.log('All servers from the desktop menu: ok');
} finally {
	await app.stop();
}
