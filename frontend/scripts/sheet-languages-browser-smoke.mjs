// The spreadsheet in every language, on a desk and as narrow as a phone, and a number corrected with a thumb: the
// line above the table is large enough, the check mark beside it keeps what was typed, the cross takes it back.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { cell, choose, create, open, shows } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const WORDS = {
	en: { more: 'More spreadsheet tools', format: 'Number format: General' },
	es: { more: 'Más herramientas de la hoja de cálculo', format: 'Formato de número: General' },
	th: { more: 'เครื่องมือสเปรดชีตเพิ่มเติม', format: 'รูปแบบตัวเลข: ทั่วไป' }
};
const SIZES = [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]];
const errors = [];
try {
	await app.api.register('owner');
	const anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	const tab = async (options) => { const page = await app.tab(await app.device(options), anna); page.on('pageerror', (error) => errors.push(error.message)); return page; };
	const page = await tab({});
	await open(page, 'sheets', await create(page, 'sheets', 'Budget', { A1: 'Rent', B1: '640', A2: 'Food', B2: '215.4', B3: '=B1/0', C1: ['12', '13'] }));

	for (const [language, words] of Object.entries(WORDS)) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of SIZES) {
			await page.setViewportSize(viewport);
			for (const [name, button] of [['tools', words.more], ['formats', words.format]]) {
				await choose(page, 'B3');
				await page.getByRole('button', { name: button, exact: true }).click();
				const menu = page.getByRole('menu').last();
				await menu.waitFor();
				await page.waitForTimeout(300);
				assert.doesNotMatch(await menu.innerText(), /office\.|\{\w+/, `${name} ${language}: every word is there`);
				await app.picture(page, `${name}-${language}${size}`);
				await page.keyboard.press('Escape');
				await menu.waitFor({ state: 'hidden' });
			}
		}
		await page.setViewportSize(SIZES[0][1]);
		await cell(page, 'C1').click();
		await page.locator('.sheet-notice').waitFor();
		await app.picture(page, `two-entries-${language}`);
	}
	console.log('- menus, formats and the choice between two entries, in every language');

	// ---- With a thumb ----
	const phone = await tab({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
	await open(phone, 'sheets', await create(phone, 'sheets', 'On the bus', { A1: 'Rent', B1: '640', B2: '=B1*2' }));
	await shows(phone, 'B2', '1280');
	await cell(phone, 'B1').tap();
	const line = phone.locator('.sheet-formula__input');
	assert((await line.boundingBox()).height >= 44, 'a thumb hits the line above the table');
	await line.tap(); await line.fill('650');
	const [cancel, keep] = await phone.locator('.sheet-formula__end').all();
	for (const button of [cancel, keep]) { const box = await button.boundingBox(); assert(box.width >= 44 && box.height >= 44 && box.x + box.width <= 390, 'a thumb hits the check mark and the cross'); }
	await app.picture(phone, 'thumb');
	await keep.tap();
	await shows(phone, 'B2', '1300');
	await cell(phone, 'B1').tap(); await line.tap(); await line.fill('9');
	await phone.locator('.sheet-formula__end').first().tap();
	await shows(phone, 'B2', '1300');
	console.log('- a number is corrected with a thumb');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('sheet languages: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
