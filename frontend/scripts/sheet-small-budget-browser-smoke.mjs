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
	// ---- Looking into a cell changes nothing ----
	const other = await create(page, 'sheets', 'Kept', { A1: '3/4/2026', A2: ['5', '7'], A3: '1-2-26', B1: '612 345 678' });
	await open(page, 'sheets', other);
	const editor = page.locator('.sheet-cell-editor');
	for (const name of ['A1', 'A2', 'A3', 'A4']) { await cell(page, name).dblclick(); await editor.waitFor(); await page.keyboard.press('Enter'); await editor.waitFor({ state: 'detached' }); }
	await page.waitForTimeout(500);
	await shows(page, 'A1', '3/4/2026'); await shows(page, 'A2', '#CONFLICT!'); await shows(page, 'A3', '1-2-26');
	assert.equal(await cell(page, 'A1').evaluate((node) => getComputedStyle(node).textAlign === 'right'), false, 'what somebody left as text stays text');
	await type(page, 'B2', '+34 612 345 678'); await shows(page, 'B2', '+34 612 345 678');
	console.log('- looking into a cell changes nothing, and a phone number stays one');

	// ---- Find, replace and color rules know what somebody typed ----
	await file('Search');
	await write({ A1: '12/30/2026', A2: '$640', A3: '38', A4: '=A3*2', B1: '12:30' });
	await choose(page, 'C1'); await page.keyboard.press('Control+h');
	const find = page.locator('.sheet-find'), count = find.locator('.sheet-find__count');
	for (const [query, found] of [['12/30/2026', '1/1'], ['Dec 30', '1/1'], ['$640', '1/1'], ['76', '1/1'], ['46386', '']]) {
		await find.getByLabel('Find', { exact: true }).fill(query); await page.waitForTimeout(300);
		const text = (await count.innerText()).replace(/\s|of/g, (part) => (part === 'of' ? '/' : ''));
		assert.equal(found ? text : /^1\//.test(text), found || false, `${query}: ${text}`);
	}
	await find.getByLabel('Find', { exact: true }).fill('38'); await find.getByLabel('Replace with', { exact: true }).fill('40');
	await find.getByRole('button', { name: 'Replace all', exact: true }).click();
	await shows(page, 'A3', '40'); await shows(page, 'A1', 'Dec 30, 2026');
	await page.keyboard.press('Escape');
	await choose(page, 'A1');
	await page.getByRole('button', { name: 'More spreadsheet tools', exact: true }).click(); await page.getByRole('menuitem', { name: /^Conditional formatting/ }).click();
	const rules = page.getByRole('region', { name: 'Conditional formatting', exact: true });
	await rules.getByLabel('When the cell').selectOption('eq'); await rules.getByLabel('Value', { exact: true }).fill('12/30/2026');
	await rules.getByRole('button', { name: 'Add rule', exact: true }).click();
	await rules.getByText(/Dec 30, 2026/).waitFor();
	assert.equal(await cell(page, 'A1').evaluate((node) => getComputedStyle(node).backgroundColor), 'rgb(255, 199, 206)');
	await app.picture(page, 'day-rule');
	console.log('- find, replace and color rules know a day when they see one');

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
