// Three things a beginner meets, in the real app at desktop and phone width: the line under the message
// box in every language, a first visit in the language of the device, and what "Reconnecting" says when
// the server is a computer at somebody's home. An empty server of its own; the browser is told that the
// home address 192.168.77.7 is this machine. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const app = await startApp(chromium, {}, ['--host-resolver-rules=MAP 192.168.77.7 127.0.0.1']);
const { api, server, address } = app;
const WORDS = {
	en: ['Whoever runs this server can read the messages in this channel.', 'Whoever runs this server can read it all.'],
	es: ['Quien lleva este servidor puede leer los mensajes de este canal.', 'Quien lleva este servidor puede leerlo todo.'],
	th: ['คนที่ดูแลเซิร์ฟเวอร์นี้อ่านข้อความในช่องนี้ได้', 'คนที่ดูแลเซิร์ฟเวอร์นี้อ่านได้ทั้งหมด']
};
const HOME = `http://192.168.77.7:${new URL(server.origin).port}`;
let stopped = false;

try {
	const owner = await api.register('alex_fixture'), friend = await api.register('friend_fixture');
	for (const person of [owner, friend]) await api('/server-center/reception/complete', { token: person.token, body: {} });

	// ---- The line under the message box ------------------------------------------------------------
	for (const [name, width] of [['desktop', 1800], ['phone', 390], ['narrow', 320]]) {
		const page = await app.tab(await app.device({ viewport: { width, height: 844 } }), friend);
		for (const [code, [full, short]] of Object.entries(WORDS)) {
			await app.setLanguage(page, code);
			// A longer language takes the short sentence on a computer too: the badge picks what fits beside the lifetime.
			const words = name === 'desktop' && code === 'en' ? full : new RegExp(`${full}|${short}`);
			const line = page.locator('.privacy-badge--colophon, .composer .privacy-badge').filter({ visible: true }).first();
			await line.locator('.privacy-badge__sentence').filter({ hasText: words, visible: true }).first().waitFor();
			const out = await line.evaluate((node) => [...node.querySelectorAll('*')].filter((part) => part.checkVisibility({ visibilityProperty: true }) && part.getClientRects().length && part.getBoundingClientRect().right > innerWidth + 1).map((part) => part.className));
			assert.deepEqual(out, [], `${name} ${code}: nothing leaves the screen`);
			await app.picture(page, `line-${name}-${code}`);
		}
		await page.context().close();
	}

	// ---- A first visit in the language of the device -------------------------------------------------
	for (const [locale, wanted] of [['es-MX', 'es'], ['th-TH', 'th'], ['fr-FR', 'en'], ['en-GB', 'en']]) {
		const context = await app.device({ locale });
		const page = await context.newPage();
		await page.goto(address, { waitUntil: 'load', timeout: 90_000 });
		await page.waitForFunction((code) => document.documentElement.lang === code && localStorage.getItem('wabi_locale') === code, wanted, { timeout: 60_000 });
		await page.locator('input[type=password]').first().waitFor({ timeout: 60_000 });
		await app.picture(page, `first-visit-${locale}`);
		// A choice stays, whatever the device speaks.
		await app.setLanguage(page, 'en');
		await page.reload({ waitUntil: 'load' });
		await page.waitForFunction(() => document.documentElement.lang === 'en');
		assert.equal(await page.evaluate(() => localStorage.getItem('wabi_locale')), 'en');
		await context.close();
	}

	// ---- The computer at home goes off ----------------------------------------------------------------
	const pages = {};
	for (const [name, origin, width] of [['home', HOME, 1280], ['home-phone', HOME, 390], ['home-narrow', HOME, 320], ['here', server.origin, 1280]]) {
		const context = await app.device({ viewport: { width, height: 844 } });
		await context.addInitScript((origin) => sessionStorage.setItem('wabi.serverUrlSession', origin), origin);
		pages[name] = await app.tab(context, { ...friend, origin }, {});
		await pages[name].locator('.badge-region[data-connection=online]').waitFor({ state: 'attached', timeout: 60_000 });
		assert.equal(await pages[name].locator('.badge').count(), 0);
	}
	await server.stop();
	stopped = true;
	for (const [name, page] of Object.entries(pages)) {
		const badge = page.locator('.badge--loud');
		await badge.waitFor({ timeout: 60_000 });
		const hint = badge.getByText("Maybe the computer it runs on is off, or you're not on its Wi-Fi.");
		if (name === 'here') { assert.equal(await hint.count(), 0, 'an address that is not at home gets no guess'); continue; }
		await hint.waitFor();
		const box = await badge.boundingBox(), field = await page.locator('.composer__input').boundingBox();
		assert.ok(box.x >= 0 && box.x + box.width <= page.viewportSize().width, `${name}: fits`);
		assert.ok(await badge.evaluate((node) => node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1), `${name}: nothing is cut off`);
		await app.picture(page, `reconnecting-${name}`);
		assert.ok(box.y + box.height <= field.y, `${name}: the message box stays free (${Math.round(box.y + box.height)}, ${Math.round(field.y)})`);
	}
	console.log('The line under the message box, the first language and a home that is off passed.');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	if (stopped) app.server.stop = async () => {};
	await app.stop();
}
