// The Android app, played in a browser with a made-up native part: a link to another site goes to the
// phone's own browser and Wabi stays where it is, and what a save button saves goes to the share sheet.
// The window's own lock and the way out of the app are Rust and Kotlin: src-tauri/src/own_page.rs has
// tests, PhoneSharePlugin.kt needs a phone.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { until } from './call-lab.mjs';

function nativePart() {
	let id = 0;
	window.asked = [];
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
		transformCallback: () => ++id, unregisterCallback() {}, convertFileSrc: (path) => path,
		async invoke(command, args) {
			window.asked.push([command, args]);
			if (command === 'phone_share_waiting') return { items: [], lost: 0 };
			if (command === 'phone_share_begin') return 'a-share';
			if (command === 'plugin:event|listen') return ++id;
			return null;
		}
	};
	window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

const app = await startApp(chromium);
const { api } = app;
try {
	const owner = await api.register('android_owner');
	await api('/server-center/reception/complete', { token: owner.token, body: {} });
	const room = (await api('/channels', { token: owner.token, body: { name: 'links', channel_type: 'text' } })).body.id;
	const context = await app.device({
		viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
		userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/146.0.0.0 Mobile Safari/537.36'
	});
	await context.addInitScript(nativePart);
	const page = await app.tab(context, owner);
	const asked = (command) => page.evaluate((command) => window.asked.filter(([one]) => one === command).map(([, args]) => args), command);
	const stays = page.url();

	await page.getByRole('button', { name: 'Channels', exact: true }).last().click();
	await page.getByRole('button', { name: /links/ }).first().click();
	await page.locator('.composer:visible textarea').first().waitFor();
	await page.evaluate(async (channelId) => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		getSocket().emit('message', { channelId, clientMessageId: crypto.randomUUID(), type: 'text', text: '[a site](https://example.com/a?b=1) and [a mail](mailto:somebody@example.com)' });
	}, room);
	for (const name of ['a site', 'a mail']) await page.getByRole('link', { name, exact: true }).last().tap();
	await until('both links are handed to other apps', async () => {
		const opened = (await asked('open_external_url')).map(({ url }) => url);
		return JSON.stringify(opened) === JSON.stringify(['https://example.com/a?b=1', 'mailto:somebody@example.com']) || opened;
	});
	assert.equal(page.url(), stays, 'Wabi is still in its window');
	console.log('ok  a link to another site leaves Wabi where it is');

	await page.evaluate(() => {
		const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['my notes'], { type: 'text/plain' })), download: 'notes.txt' });
		document.body.append(link); link.click(); link.remove();
	});
	await until('the share sheet has the file', async () => {
		const [begun, [piece], [opened]] = [await asked('phone_share_begin'), await asked('phone_share_add'), await asked('phone_share_open')];
		return (begun.length === 1 && atob(piece?.data ?? '') === 'my notes' && opened?.files?.[0]?.name === 'notes.txt') || { begun, piece, opened };
	});
	assert.equal(await page.getByText('downloads folder').count(), 0, 'nothing claims a download');
	console.log('ok  a save button opens the share sheet with the file');
	console.log('PASS: links and saving in the Android app');
} catch (error) {
	await app.failed();
	throw error;
} finally { await app.stop(); }
