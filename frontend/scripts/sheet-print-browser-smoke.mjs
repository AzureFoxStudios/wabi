// A sheet on paper or as a PDF: every used row and nothing else of the app, dark on white, no number cut off,
// with the numbers of this moment. The print window itself belongs to the browser, so this check stands in for it.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { cell, choose, create, open, shows, type } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const errors = [];
/** Pages of a PDF, as Chromium writes them. */
const pages = (pdf) => (pdf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
const onPaper = (page) => page.evaluate(() => [...document.querySelectorAll('.sheet-print table')].map((table) => [...table.rows].map((row) => [...row.cells].map((one) => one.textContent))));

try {
	await app.api.register('owner');
	const anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	const page = await app.tab(await app.device(), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	/** What the browser's print window would show, and the PDF that comes out of it. */
	const paper = async (name) => {
		await page.waitForFunction(() => window.printed > 0);
		await page.emulateMedia({ media: 'print' });
		const seen = await page.evaluate(() => {
			const shown = [...document.body.children].filter((node) => getComputedStyle(node).display !== 'none').map((node) => node.className);
			const cut = [...document.querySelectorAll('.sheet-print :is(td, th)')].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent);
			const charts = [...document.querySelectorAll('.sheet-print svg.sheet-chart__drawing')].map((node) => [...node.querySelectorAll('rect, text')].map((part) => part.getBoundingClientRect()).filter((box) => box.width > 3 && box.height > 3).length);
			return { charts, shown, cut, back: getComputedStyle(document.body).backgroundColor, ink: getComputedStyle(document.querySelector('.sheet-print')).color, title: window.printTitle };
		});
		const pdf = await page.pdf({ preferCSSPageSize: true });
		await page.emulateMedia({ media: 'screen' });
		if (pictures) writeFileSync(join(pictures, `${name}.pdf`), pdf);
		assert.deepEqual(seen.shown, ['sheet-print'], 'nothing else of the app is on the paper');
		assert.deepEqual(seen.cut, [], 'nothing is cut off');
		assert.deepEqual([seen.back, seen.ink], ['rgb(255, 255, 255)', 'rgb(0, 0, 0)']);
		await page.evaluate(() => { window.printed = 0; });
		return { ...seen, pages: pages(pdf) };
	};
	await page.evaluate(() => {
		window.printed = 0;
		window.print = () => { dispatchEvent(new Event('beforeprint')); window.printed++; window.printTitle = document.title; dispatchEvent(new Event('afterprint')); };
	});

	// ---- A small budget, with a cell still open ----
	await open(page, 'sheets', await create(page, 'sheets', 'Budget', { A1: 'What we spent in December', A2: 'What', B2: 'Amount', A3: 'Rent', A4: 'Food', A5: 'Total' }));
	await type(page, 'B3', '$640'); await type(page, 'B4', '$215.40'); await type(page, 'B5', '=SUM(B3:B4)');
	await shows(page, 'B5', '$855.40');
	await choose(page, 'A2'); await page.keyboard.press('Shift+ArrowRight'); await page.keyboard.press('Control+b');
	await choose(page, 'A3'); await page.keyboard.press('Shift+ArrowRight'); await page.keyboard.press('Shift+ArrowDown');
	await page.getByRole('button', { name: 'Chart', exact: true }).click(); await page.getByRole('menuitem', { name: 'Bar chart' }).click();
	await page.locator('.sheet-charts svg.sheet-chart__drawing').waitFor();
	await cell(page, 'B3').dblclick();
	await page.locator('.sheet-cell-editor').fill('$700');
	await page.keyboard.press('Control+p');
	const before = await page.title(), budget = await paper('budget');
	assert.deepEqual(await onPaper(page), [[['What we spent in December'], ['What', 'Amount'], ['Rent', '$700.00'], ['Food', '$215.40'], ['Total', '$915.40']]]);
	assert.equal(budget.title, 'Budget');
	assert.equal(budget.pages, 1);
	assert.equal(budget.charts.length, 1);
	assert(budget.charts[0] >= 6, `two bars, two names and the numbers beside them are drawn, not ${budget.charts[0]} things`);
	assert.equal(await page.locator('.sheet-print button').count(), 0);
	await page.waitForFunction((title) => document.title !== title, 'Budget');
	console.log(`- a budget on one page, with what was just typed and its chart (the tab said "${before}")`);

	// ---- From the menu, in every language and on a phone ----
	for (const [language, options, name] of [['en', 'Sheets options', 'Print or save as PDF'], ['es', 'Opciones de Hojas', 'Imprimir o guardar como PDF'], ['th', 'ตัวเลือกของชีต', 'พิมพ์หรือบันทึกเป็น PDF']]) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await page.setViewportSize(viewport); await page.waitForTimeout(400);
			await page.getByRole('button', { name: options, exact: true }).click();
			const entry = page.getByRole('menuitem', { name: new RegExp(`^${name}`) });
			await entry.scrollIntoViewIfNeeded(); await page.waitForTimeout(300);
			await app.picture(page, `menu-${language}${size}`);
			await entry.click();
			await page.waitForFunction(() => window.printed > 0);
			await page.evaluate(() => { window.printed = 0; });
		}
		await page.setViewportSize({ width: 1280, height: 900 });
	}
	await app.setLanguage(page, 'en');

	// ---- An app without a print window says so ----
	await page.evaluate(() => { window.really = window.print; window.print = () => undefined; });
	for (const [language, words] of [['th', 'แอปนี้ไม่มีหน้าต่างสำหรับพิมพ์'], ['es', 'Esta aplicación no tiene ventana de impresión'], ['en', 'This app has no print window']]) {
		await app.setLanguage(page, language);
		await choose(page, 'A1'); await page.locator('.sheet-grid').focus(); await page.keyboard.press('Control+p');
		await page.getByText(words).waitFor();
		await app.picture(page, `no-window-${language}`);
	}
	assert.equal(await page.locator('.sheet-print').count(), 0);
	await page.evaluate(() => { window.print = window.really; });
	console.log('- the menu has it in three languages, and an app that can’t print says so');

	// ---- A long list, sorted ----
	const list = { A1: 'Name', B1: 'Amount' };
	for (let i = 2; i <= 100; i++) { list[`A${i}`] = `Person ${i}`; list[`B${i}`] = String(i * 1000); }
	await open(page, 'sheets', await create(page, 'sheets', 'List', list));
	await shows(page, 'B2', '2000');
	await page.locator('.sheet-grid').focus(); await page.keyboard.press('Control+p');
	const long = await paper('list'), [rows] = await onPaper(page);
	assert.equal(rows.length, 100, 'also the rows that were not in sight');
	assert(long.pages >= 2 && long.pages <= 4, `${long.pages} pages`);
	assert.deepEqual(await page.locator('.sheet-print thead th').allTextContents(), ['Name', 'Amount'], 'the names of the columns stand on every page');
	await page.getByRole('textbox', { name: 'Filter my view' }).fill('Person 9'); await page.waitForTimeout(300);
	await page.locator('.sheet-grid').focus(); await page.keyboard.press('Control+p');
	await paper('filtered');
	assert.equal((await onPaper(page))[0].length, 11, 'only what the filter leaves');
	console.log('- a long list goes over several pages, with its titles on each; a filtered one shows what is in sight');

	// ---- More columns than a page has room for ----
	const wide = {};
	for (let c = 0; c < 20; c++) { const letter = String.fromCharCode(65 + c); wide[`${letter}1`] = c ? `Week ${c}` : 'Who'; wide[`${letter}2`] = c ? String(c * 11) : 'Mia'; }
	await open(page, 'sheets', await create(page, 'sheets', 'Weeks', wide));
	await shows(page, 'B2', '11');
	await page.locator('.sheet-grid').focus(); await page.keyboard.press('Control+p');
	const weeks = await paper('weeks'), parts = await onPaper(page);
	assert.equal(parts.length, 2); assert.equal(weeks.pages, 2);
	assert(parts.every(([, row]) => row[0] === 'Mia'), 'who it is about stands on both pages');
	assert.deepEqual(parts.flatMap(([, row]) => row.slice(1)), Array.from({ length: 19 }, (_, c) => String((c + 1) * 11)));
	console.log('- many columns go side by side over two pages');

	// ---- Not ours, and nothing there ----
	await page.evaluate(() => { window.ours = null; addEventListener('keydown', (event) => { if (event.key === 'p' && window.ours === null) { window.ours = event.defaultPrevented; event.preventDefault(); } }); });
	await page.getByRole('textbox', { name: 'Document title' }).focus(); await page.keyboard.press('Control+p');
	assert.equal(await page.evaluate(() => window.ours), false, 'Ctrl+P outside the sheet stays with the browser');
	await open(page, 'sheets', await create(page, 'sheets', 'Empty'));
	await choose(page, 'A1');
	await page.locator('.sheet-grid').focus(); await page.keyboard.press('Control+p');
	await page.getByText('There is nothing on this sheet to print yet.').waitFor();
	assert.equal(await page.locator('.sheet-print').count(), 0, 'nothing of the last one stays behind');
	console.log('- Ctrl+P next to the sheet is not ours, and an empty sheet says so');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('Sheet on paper: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
