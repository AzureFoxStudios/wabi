// A small budget typed from nothing, the way people write: days, money, percent, times, a whole column added up,
// everyday functions, and a chart that stays in the file. No cell may show that Wabi didn't understand.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { cell, choose, create, open, shows, type } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const narrow = async (page, name) => { await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(400); await app.picture(page, `${name}-narrow`); await page.setViewportSize({ width: 1280, height: 900 }); };
const words = (page) => page.locator('.sheet-grid tbody').innerText();
const errors = [];
try {
	await app.api.register('owner');
	const anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	const page = await app.tab(await app.device(), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	const file = async (title) => { const made = await create(page, 'sheets', title); await open(page, 'sheets', made); return made; };
	const write = async (cells) => { for (const [name, text] of Object.entries(cells)) await type(page, name, text); };
	const reads = async (cells) => { for (const [name, text] of Object.entries(cells)) await shows(page, name, text); };

	// ---- Typed the way people write ----
	const budget = await file('Budget');
	await write({ A1: 'Rent', B1: '$640', C1: '12/30/2026', A2: 'Food', B2: '$215.40', C2: '30 Dec 2026', A3: 'Bus', B3: '$1,038', C3: 'yesterday', A5: 'All', B5: '=SUM(B1:B3)', D1: '5 %', D2: '1,234', D3: '12:30', D5: '=B5*D1' });
	await reads({ B1: '$640.00', B3: '$1,038.00', B5: '$1,893.40', D1: '5%', D2: '1,234', D5: '$94.67' });
	await type(page, 'E1', '=SUM(B:B)');
	await shows(page, 'E1', '$3,786.80');
	await app.picture(page, 'typed-en'); await narrow(page, 'typed-en');
	for (const [language, day, number, money] of [['es', '30/12/2026', '1.234,5', '5 €'], ['th', '30/12/2026', '1,234.5', '฿5']]) {
		await app.setLanguage(page, language);
		const at = language === 'es' ? 7 : 8;
		await write({ [`A${at}`]: day, [`B${at}`]: number, [`C${at}`]: money, [`D${at}`]: '12:30' });
		assert.equal(await cell(page, `A${at}`).evaluate((node) => getComputedStyle(node).textAlign), 'right', `${language}: a day is a day`);
		await app.picture(page, `typed-${language}`);
	}
	await app.setLanguage(page, 'en');
	await shows(page, 'B7', '1,234.5');
	for (const language of ['en', 'es', 'th']) {
		await app.setLanguage(page, language);
		await page.waitForTimeout(500);
		assert.deepEqual(await page.locator('.sheet-grid td.num').evaluateAll((cells) => cells.filter((node) => [node, ...node.children].some((part) => part.scrollWidth > part.clientWidth + 1)).map((node) => node.innerText)), [], `${language}: no number is cut off`);
		await app.picture(page, `wide-${language}`);
	}
	await app.setLanguage(page, 'en');
	console.log('- days, money, percent, numbers and times, the way each language writes them');

	// ---- Everyday functions ----
	await file('Functions');
	await write({ A1: 'pear', A2: 'apple', A3: 'pear', B1: '3', B2: '5', B3: '7', D1: '=UNIQUE(A1:A3)', E1: '=SUMPRODUCT(B1:B3,B1:B3)', E2: '=TEXTJOIN(", ",TRUE,SORT(A1:A3))', E3: '=NETWORKDAYS(DATE(2026,12,1),DATE(2026,12,31))', E4: '=IFERROR(VLOOKUP("kiwi",A1:B3,2,FALSE),"none")' });
	await reads({ D1: 'pear', D2: 'apple', E1: '83', E2: 'apple, pear, pear', E3: '23', E4: 'none' });
	await choose(page, 'D2');
	await page.locator('.sheet-formula__tag').waitFor();
	await app.picture(page, 'functions-en');
	for (const language of ['en', 'es', 'th']) {
		await app.setLanguage(page, language);
		await choose(page, 'E6'); await page.keyboard.type('=SUMI');
		await page.getByRole('option').first().waitFor();
		await app.picture(page, `suggestions-${language}`);
		if (language === 'en') await narrow(page, 'suggestions-en');
		await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
	}
	await app.setLanguage(page, 'en');
	console.log('- everyday functions, and one whose results fill the cells below it');

	// ---- A chart that stays ----
	await open(page, 'sheets', budget);
	await cell(page, 'A1').click(); await cell(page, 'B3').click({ modifiers: ['Shift'] });
	await page.getByRole('button', { name: 'Chart', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Bar chart' }).click();
	const chart = page.locator('.sheet-charts');
	await chart.locator('svg').first().waitFor();
	for (const language of ['en', 'es', 'th']) { await app.setLanguage(page, language); await chart.scrollIntoViewIfNeeded(); await page.waitForTimeout(300); await app.picture(page, `chart-${language}`); }
	await app.setLanguage(page, 'en');
	await narrow(page, 'chart-en');
	await page.getByRole('button', { name: 'Sheets library', exact: true }).click();
	await page.locator('.workspace-library').waitFor();
	await open(page, 'sheets', budget);
	await chart.locator('svg').first().waitFor();
	console.log('- a chart is still there when the file is opened again');

	assert.doesNotMatch(await words(page), /#UNSUPPORTED!|#NAME\?|#VALUE!/);
	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('small budget: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
