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
			await page.setViewportSize(viewport);
			await page.waitForTimeout(400);
			assert.doesNotMatch(await dialog(page).innerText(), /office\.sheets\.|\{\w+/, `${name} ${language}: every word is there`);
			const over = await dialog(page).evaluate((node) => Math.round(node.getBoundingClientRect().right - innerWidth));
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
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
