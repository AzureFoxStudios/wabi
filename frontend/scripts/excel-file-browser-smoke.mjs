// An Excel file, opened, changed and saved again. Before anything is made, the person sees what Wabi has no place
// for; before saving, what the file won't hold. Days, money, percent, widths and formulas come back as they were.
// The file is written by LibreOffice (household-file.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import * as XLSX from 'xlsx';
import { HOUSEHOLD } from './household-file.mjs';
import { cell, choose, shows, type } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const LANGUAGES = ['en', 'es', 'th'];
const dialog = (page) => page.getByRole('dialog').last();

/** The same dialog in every language, on a desk and as narrow as a phone. */
async function everywhere(page, name) {
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await app.resize(page, viewport);
			await page.waitForTimeout(400);
			assert.doesNotMatch(await dialog(page).innerText(), /office\.sheets\.|\{\w+/, `${name} ${language}: every word is there`);
			const over = await dialog(page).evaluate((node) => Math.round(node.getBoundingClientRect().right - innerWidth));
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
			const outside = await dialog(page).evaluate((node) => { const box = node.getBoundingClientRect(); return [...node.querySelectorAll('button')].filter((button) => { const { left, right } = button.getBoundingClientRect(); return left < box.left || right > box.right; }).map((button) => button.textContent.trim()); });
			assert.deepEqual(outside, [], `${name} ${language}${size}: every button is inside`);
			await app.picture(page, `${name}-${language}${size}`);
		}
		await page.setViewportSize({ width: 1280, height: 900 });
	}
	await app.setLanguage(page, 'en');
}
const save = async (page, format) => { await page.getByRole('button', { name: 'Sheets options', exact: true }).click(); await page.getByRole('menuitem', { name: new RegExp(`^${format}`) }).click(); };

const errors = [];
try {
	await app.api.register('owner');
	const anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	const page = await app.tab(await app.device({ acceptDownloads: true }), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.evaluate(async () => (await import('/src/lib/workspaces/bridge.ts')).openWorkspace('sheets', {}));
	const on = page.getByRole('button', { name: 'Turn on Sheets' }), library = page.locator('.sheets-library .workspace-library');
	await on.or(library).first().waitFor({ timeout: 60_000 });
	if (await on.isVisible()) await on.click();
	await library.waitFor();

	// ---- Open it ----
	await page.locator('.sheets-library input[type="file"]').setInputFiles(HOUSEHOLD);
	await dialog(page).getByText('What Wabi has no place for').waitFor({ timeout: 60_000 });
	await everywhere(page, 'open');
	await dialog(page).getByRole('button', { name: 'Open as a private spreadsheet', exact: true }).click();
	await page.locator('.sheet-grid').waitFor();
	await shows(page, 'C7', '$913.39');
	await shows(page, 'D3', '70.1%');
	assert.notEqual((await cell(page, 'E7').innerText()).trim(), '', 'a formula Wabi does not know shows its last result');
	await choose(page, 'E7');
	await page.getByText('Saved result', { exact: true }).waitFor();
	for (const language of LANGUAGES) { await app.setLanguage(page, language); await page.waitForTimeout(300); await app.picture(page, `file-${language}`); }
	await app.setLanguage(page, 'en');
	console.log('- an Excel file opens with its days, money and percent, and an unknown formula keeps its result');

	// ---- Change a number ----
	await type(page, 'C3', '700');
	await shows(page, 'C7', '$973.39');
	await choose(page, 'E7');
	await page.getByText('Old result', { exact: true }).waitFor();
	await app.picture(page, 'old-result');
	await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(400); await app.picture(page, 'old-result-narrow'); await page.setViewportSize({ width: 1280, height: 900 });
	console.log('- after a change that result is marked as old');

	// ---- Cells joined into one ----
	const joined = page.locator('.sheet-joined'), at = async (name) => (await cell(page, name).boundingBox()), name = page.locator('.sheet-formula__name');
	const covers = async () => {
		const [box, first, last] = [await joined.boundingBox(), await at('A1'), await at('D1')];
		assert(Math.abs(box.x - first.x) < 1.5 && Math.abs(box.y - first.y) < 1.5 && Math.abs(box.x + box.width - last.x - last.width) < 1.5 && Math.abs(box.height - first.height) < 1.5, `the joined cell lies over its cells: ${JSON.stringify([box, first, last])}`);
	};
	await page.setViewportSize({ width: 2200, height: 900 }); // all five columns in sight, nothing scrolls
	await choose(page, 'A3');
	await page.waitForFunction(() => document.querySelector('.sheet-grid').scrollLeft === 0);
	await covers();
	const title = (await joined.innerText()).trim();
	assert.notEqual(title, '');
	const middle = await at('B1');
	await page.mouse.click(middle.x + 20, middle.y + 10);
	assert.equal(await name.inputValue(), 'A1', 'a click anywhere on it takes the whole');
	await page.keyboard.press('ArrowRight'); assert.equal(await name.inputValue(), 'E1');
	await page.keyboard.press('ArrowLeft'); assert.equal(await name.inputValue(), 'A1');
	await page.keyboard.press('Tab'); assert.equal(await name.inputValue(), 'E1');
	await page.mouse.dblclick(middle.x + 20, middle.y + 10);
	const editor = page.locator('.sheet-cell-editor');
	assert.equal(await editor.inputValue(), title);
	assert((await editor.boundingBox()).width >= (await joined.boundingBox()).width - 2, 'the field is as wide as the joined cell');
	await app.picture(page, 'joined-editing');
	await page.keyboard.press('Escape');
	const tools = async (entry) => { await page.getByRole('button', { name: 'More spreadsheet tools', exact: true }).click(); await page.getByRole('menuitem', { name: entry, exact: true }).click(); };
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		await page.mouse.click(middle.x + 20, middle.y + 10, { button: 'right' });
		await page.getByRole('menu').last().waitFor(); await page.waitForTimeout(300);
		await app.picture(page, `joined-menu-${language}`);
		await page.keyboard.press('Escape');
	}
	await app.setLanguage(page, 'en');
	await tools('Unmerge cells');
	await joined.waitFor({ state: 'detached' });
	await choose(page, 'A1');
	for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
	await tools('Merge cells');
	await joined.waitFor(); await covers();
	await choose(page, 'A3'); await page.keyboard.press('Shift+ArrowRight');
	await tools('Merge cells');
	await page.getByText('Merged cells keep only what is in the first one.').waitFor();
	assert.equal(await joined.count(), 1, 'nothing goes without a word');
	await app.picture(page, 'joined-refused');
	await page.locator('.sheet-notice').getByRole('button').last().click();
	await page.getByRole('button', { name: /^Sort my view/ }).click(); await page.getByRole('menuitemradio', { name: 'Selected column: descending' }).click();
	await joined.waitFor({ state: 'detached' });
	await page.getByRole('button', { name: /^Sort my view/ }).click(); await page.getByRole('menuitemradio', { name: 'Original row order' }).click();
	await joined.waitFor();
	await page.setViewportSize({ width: 1280, height: 900 });
	await choose(page, 'E7');
	console.log('- joined cells are one cell for the eye, the mouse and the keyboard, and can be parted and joined');

	// ---- Save it ----
	await save(page, 'XLSX');
	await dialog(page).getByRole('button', { name: 'Get the original file', exact: true }).waitFor({ timeout: 60_000 });
	await everywhere(page, 'save');
	const original = page.waitForEvent('download');
	await dialog(page).getByRole('button', { name: 'Get the original file', exact: true }).click();
	assert(readFileSync(await (await original).path()).equals(readFileSync(HOUSEHOLD)), 'the original comes back byte for byte');
	const saved = page.waitForEvent('download');
	await dialog(page).getByRole('button', { name: 'Save anyway', exact: true }).click();
	const book = XLSX.read(readFileSync(await (await saved).path()), { cellNF: true }), sheet = book.Sheets.Household;
	assert.deepEqual(book.SheetNames, ['Household', 'In baht']);
	assert.deepEqual([sheet.A3.w, sheet.C3.v, sheet.C7.v, sheet.C7.f, sheet.C8.w], ['01/12/2026', 700, 973.39, 'SUM(C3:C6)', '12:30']);
	assert.deepEqual(sheet['!merges'].map(XLSX.utils.encode_range), ['A1:D1']);
	assert.equal(book.Sheets['In baht'].B2.f.replace(/[$']/g, ''), 'Household!C7*B1');
	console.log('- before saving it says what is lost, the original is one click away, and the file holds the rest');

	// ---- As text ----
	await save(page, 'CSV');
	await dialog(page).getByText('The other sheets: In baht').waitFor();
	await app.picture(page, 'save-csv');
	await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();
	await dialog(page).waitFor({ state: 'hidden' });

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('Excel file: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
