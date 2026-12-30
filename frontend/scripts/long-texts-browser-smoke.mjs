// A slide in Thai holds as many letters as one in English, and the others get it. What doesn't fit is stopped at
// the field. A server from before that counts bytes: then the notice names the slide and says how much is too much.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { create, open } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '200' });
const PRESENT = 'present', LIMIT = 16_000, LETTER = 'ก';
const LANGUAGES = ['en', 'es', 'th'];
const TOO_LONG = { en: 'The text of slide 1 is 2,667 characters too long', es: 'Al texto de la diapositiva 1 le sobran 2667 caracteres', th: 'สไลด์ที่ 1 ยาวเกินไป 2,667' };
const FULL = { en: 'No more fits here. The limit is 16,000 characters.', es: '16.000', th: '16,000' };

const text = (page) => page.getByLabel('Slide text', { exact: true });
const dialog = (page) => page.getByRole('dialog', { name: /^Share / });
async function share(page, person) {
	await page.getByRole('button', { name: 'Share…', exact: true }).click();
	await page.getByLabel('Person', { exact: true }).selectOption(String(person.id));
	await page.getByRole('button', { name: 'Add person', exact: true }).click();
	await dialog(page).getByRole('button', { name: 'Share', exact: true }).click();
	await dialog(page).waitFor({ state: 'hidden' });
}
const holds = (page, count) => page.waitForFunction((count) => document.querySelector('[aria-label="Slide text"]')?.value.length === count, count, { timeout: 30_000 });
/** The same screen in every language, on a desk and as narrow as a phone. */
async function everywhere(page, name, look) {
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		await look(language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await page.setViewportSize(viewport);
			await page.waitForTimeout(300);
			const over = await page.locator('.wabi-workspace').first().evaluate((node) => node.scrollWidth - node.clientWidth);
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
			await app.picture(page, `${name}-${language}${size}`);
		}
		await page.setViewportSize({ width: 1280, height: 900 });
	}
	await app.setLanguage(page, 'en');
}

const errors = [];
try {
	const owner = await app.api.register('owner'), anna = await app.api.register('anna'), ben = await app.api.register('ben');
	for (const person of [anna, ben]) await app.api('/server-center/reception/complete', { token: person.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const tab = async (person) => { const page = await app.tab(await app.device(), person); page.on('pageerror', (error) => errors.push(error.message)); return page; };
	const a = await tab(anna), b = await tab(ben);

	// ---- A slide full of Thai ----
	const deck = await create(a, PRESENT, 'Long slides');
	await open(a, PRESENT, deck); await share(a, ben);
	await open(b, PRESENT, deck);
	await text(b).fill(LETTER.repeat(LIMIT));
	await holds(a, LIMIT);
	console.log('- a slide with 16,000 Thai letters reaches the other person');
	await text(b).press('Control+End');
	await b.keyboard.insertText('ขข');
	assert.equal(await text(b).inputValue(), LETTER.repeat(LIMIT), 'nothing that is there goes');
	await everywhere(b, 'full', (language) => b.locator('.present-hint').getByText(FULL[language]).waitFor());
	console.log('- what does not fit is stopped at the field, in words');

	// ---- The same on a server that counts bytes ----
	const c = await tab(ben);
	await c.route('**/api/workspace/capabilities', async (route) => {
		const response = await route.fetch(), { textCounts, ...older } = await response.json();
		await route.fulfill({ response, json: older });
	});
	await c.route('**/api/workspace/artifacts/*/sync', (route) => (route.request().postDataJSON().update?.length ?? 0) > 16_000 * 4 / 3 ? route.fulfill({ status: 400, json: { error: 'Slide text is too long' } }) : route.continue());
	await open(c, PRESENT, deck);
	await holds(c, LIMIT);
	await text(c).fill('ข'.repeat(8000));
	await everywhere(c, 'older-server', async (language) => { await c.locator('.workspace-notice').getByText(TOO_LONG[language]).waitFor(); await c.locator('.present-hint').first().waitFor(); });
	await text(c).fill('สั้น');
	await holds(a, 4);
	await c.locator('.workspace-notice').waitFor({ state: 'detached' });
	console.log('- on an older server the notice names the slide, and a shorter text goes out by itself');

	// ---- A slide that was undone after somebody else wrote on it ----
	await c.close();
	const FILM = '.present-film__hit', slides = (page) => page.locator(FILM);
	const start = await slides(b).count();
	await a.getByRole('button', { name: 'Add slide', exact: true }).click();
	await b.waitForFunction(([selector, count]) => document.querySelectorAll(selector).length > count, [FILM, start], { timeout: 30_000 });
	await slides(b).last().click();
	await text(b).fill('Written by Ben');
	await a.waitForFunction(() => document.querySelector('[aria-label="Slide text"]')?.value === 'Written by Ben', null, { timeout: 30_000 });
	await slides(a).last().focus();
	await a.keyboard.press('Control+z');
	await b.waitForFunction(([selector, count]) => document.querySelectorAll(selector).length === count, [FILM, start], { timeout: 30_000 });
	for (const [language, back] of [['th', 'นำ “New slide” กลับมา'], ['es', 'Recuperar «New slide»'], ['en', 'Bring back “New slide”']]) {
		await app.setLanguage(b, language);
		await slides(b).first().click({ button: 'right' });
		const item = b.getByRole('menuitem', { name: back });
		await item.waitFor();
		await app.picture(b, `bring-back-${language}`);
		if (language === 'en') await item.click(); else await b.keyboard.press('Escape');
	}
	await a.waitForFunction(([selector, count]) => document.querySelectorAll(selector).length > count, [FILM, start], { timeout: 30_000 });
	await slides(a).last().click();
	assert.equal(await text(a).inputValue(), 'Written by Ben');
	console.log('- a slide that was undone can be brought back by the one who wrote on it');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('long texts: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
