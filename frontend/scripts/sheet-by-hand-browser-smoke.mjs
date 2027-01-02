// A hand in a spreadsheet. While somebody writes in a cell, copy, paste and the mouse belong to the text. In a
// sorted or filtered view, picked cells, AutoSum and a filled block mean the rows somebody sees, under their own
// numbers. Choosing between two people's entries changes the cell it was asked about. And the numbers are right.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { cell, choose, create, open, shows, type } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const SHEET = 'sheets';
const bar = (page) => page.locator('.sheet-formula__input').inputValue();
const editor = (page) => page.locator('.sheet-cell-editor');
const middle = async (page, name) => { const box = await cell(page, name).boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
/** As quick as a hand can be: it lets go before the page has drawn once more. */
async function drag(page, from, to) {
	await page.mouse.move(...await middle(page, from)); await page.mouse.down();
	await page.mouse.move(...await middle(page, to), { steps: 4 });
	await page.mouse.up();
}
const empties = async (page, name) => { const place = await cell(page, name).elementHandle(); await page.waitForFunction((node) => node.textContent.trim() === '', place); };
const tool = (page, name) => page.getByRole('button', { name, exact: true });
const sort = async (page, entry) => { await page.getByRole('button', { name: /^Sort my view/ }).click(); await page.getByRole('menuitemradio', { name: entry }).click(); };
/** The numbers beside the rows somebody sees. */
const rowNumbers = (page, count) => page.locator('.sheet-grid tbody th.row-label').evaluateAll((heads, count) => heads.slice(0, count).map((head) => Number(head.textContent)), count);

const errors = [];
try {
	await app.api.register('owner');
	const anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	const page = await app.tab(await app.device({ permissions: ['clipboard-read', 'clipboard-write'] }), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	const file = async (title, cells) => { await open(page, SHEET, await create(page, SHEET, title, cells)); };

	// ---- The right numbers ----
	await file('Household', {
		A1: 'Rent', B1: '640', A2: 'Food', B2: '215.4', A3: 'Apples', B3: '3.2', A4: 'apple juice', B4: '2.1', A5: 'Bus', B5: 'none yet',
		D1: '=SUMIF(A1:A5,"app*",B1:B5)', D2: '=COUNTIF(B1:B5,"<5")', D3: '=SUM(B1:B5)', D4: '=0.1+0.2=0.3', D5: '=-2^2', D6: '=2^3^2', D7: '=C9=0', D8: '=C9=""', D9: '="RENT"=A1'
	});
	for (const [name, text] of Object.entries({ D1: '5.3', D2: '2', D3: '860.7', D4: 'TRUE', D5: '4', D6: '64', D7: 'TRUE', D8: 'TRUE', D9: 'TRUE' })) await shows(page, name, text);
	await choose(page, 'D1');
	await app.picture(page, 'right-numbers');
	console.log('- the numbers people know from Excel');

	// ---- Copy, paste and the mouse inside a cell ----
	await choose(page, 'F1'); await page.keyboard.type('one two');
	await editor(page).evaluate((field) => field.setSelectionRange(0, 3));
	await page.keyboard.press('Control+c');
	await editor(page).evaluate((field) => field.setSelectionRange(7, 7));
	await page.keyboard.press('Control+v');
	assert.equal(await editor(page).inputValue(), 'one twoone');
	const box = await editor(page).boundingBox();
	await page.mouse.click(box.x + 14, box.y + box.height / 2);
	assert.equal(await editor(page).inputValue(), 'one twoone', 'a click in the text keeps the cell open');
	await page.keyboard.press('Home'); await page.keyboard.type('>');
	await page.mouse.dblclick(box.x + 14, box.y + box.height / 2);
	assert.equal(await editor(page).inputValue(), '>one twoone');
	await page.keyboard.press('Enter');
	await shows(page, 'F1', '>one twoone');
	assert.equal(await cell(page, 'F2').innerText().then((text) => text.trim()), '');
	console.log('- copy, paste and clicks inside a cell stay in its text');

	// ---- A list typed the way everybody types one ----
	await file('Party', { A9: 'end' });
	const active = async (page, name) => { await page.waitForTimeout(150); return cell(page, name).evaluate((node) => node.classList.contains('active')); };
	const typed = async (rows) => { for (const row of rows) { for (const [i, text] of row.entries()) { await page.keyboard.type(text); await page.keyboard.press(i < row.length - 1 ? 'Tab' : 'Enter'); } } };
	await choose(page, 'B2'); await typed([['Who', 'Chips', 'Cola'], ['Mia', '3', '1'], ['Noi', '2', '4']]);
	for (const [name, text] of Object.entries({ B2: 'Who', C2: 'Chips', D2: 'Cola', B3: 'Mia', C3: '3', D3: '1', B4: 'Noi', C4: '2', D4: '4' })) await shows(page, name, text);
	assert(await active(page, 'B5'), 'Enter goes back under the cell where the Tabs began');
	await app.picture(page, 'typed-list');
	// A click or an arrow forgets where they began.
	await page.keyboard.type('Lek'); await page.keyboard.press('Tab'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Enter');
	assert(await active(page, 'D6'), 'after an arrow key, Enter goes straight down');
	await choose(page, 'B6'); await page.keyboard.press('Tab'); await cell(page, 'C6').click(); await page.keyboard.press('Enter');
	assert(await active(page, 'C7'), 'after a click, Enter goes straight down');
	// In the last row there is no next one, so the cursor stays where it is and not on the name just typed.
	await choose(page, 'B100'); await typed([['Mia', '3']]);
	assert(await active(page, 'C100'), 'Enter in the last row stays there');
	console.log('- a list typed with Tab and Enter keeps its columns');

	// ---- Rows somebody sorted for themselves ----
	const list = { A1: 'Mia', B1: '30', A2: 'Noi', B2: '10', A3: 'Lek', B3: '40', A4: 'Ana', B4: '20' };
	await file('Points', list);
	await choose(page, 'B1'); await sort(page, 'Selected column: descending');
	await shows(page, 'B1', '40');
	assert.deepEqual(await rowNumbers(page, 5), [3, 1, 4, 2, 5], 'a row keeps its number');
	await choose(page, 'A1'); await shows(page, 'A1', 'Lek');
	assert.deepEqual(await rowNumbers(page, 4), [3, 1, 4, 2], 'looking at another column does not sort again');
	// The two highest: rows 3 and 1 of the sheet, which lie apart.
	await cell(page, 'D1').dblclick(); await page.keyboard.type('=SUM(');
	await drag(page, 'B1', 'B2');
	assert.equal(await editor(page).inputValue(), '=SUM(B1,B3');
	await page.keyboard.type(')'); await page.keyboard.press('Enter');
	await shows(page, 'D1', '70');
	await app.picture(page, 'sorted');
	await sort(page, 'Original row order');
	await shows(page, 'D3', '70');
	console.log('- cells picked in a sorted view are the ones somebody pointed at');

	// ---- … or filtered ----
	await file('Shopping', { A1: 'fruit', B1: '1', A2: 'bread', B2: '2', A3: 'fruit', B3: '4', A4: 'milk', B4: '8', A5: 'fruit', B5: '16', A6: 'fruit total' });
	await page.getByLabel('Filter my view', { exact: true }).fill('fruit');
	await page.waitForFunction(() => document.querySelectorAll('.sheet-grid tbody th.row-label').length === 4);
	assert.deepEqual(await rowNumbers(page, 4), [1, 3, 5, 6]);
	await cell(page, 'B4').click();
	await page.keyboard.press('Alt+=');
	assert.equal(await bar(page), '=SUM(B1,B3,B5)');
	await page.keyboard.press('Enter');
	await shows(page, 'B4', '21');
	await app.picture(page, 'filtered');
	await page.getByLabel('Filter my view', { exact: true }).fill('');
	await shows(page, 'B6', '21');
	console.log('- AutoSum in a filtered view adds up what is in sight');

	// ---- Two people wrote into one cell ----
	await file('Together', { A1: 'before', B2: ['12', '13'], C3: 'after' });
	await shows(page, 'B2', '#CONFLICT!');
	await drag(page, 'B2', 'C3');
	await page.locator('.sheet-notice').getByRole('button', { name: '13', exact: true }).click();
	await shows(page, 'B2', '13');
	await shows(page, 'C3', 'after');
	assert.equal(await page.locator('.sheet-notice').count(), 0);
	console.log('- the chosen entry goes into its own cell');

	// ---- Two entries can't travel as one ----
	await file('Both', { A1: '1', B2: ['12', '13'] });
	await shows(page, 'B2', '#CONFLICT!');
	await choose(page, 'B2'); await page.keyboard.press('Control+x');
	await page.getByText('Two people wrote in one of these cells at once').waitFor();
	await app.picture(page, 'cut-conflict');
	await page.locator('.sheet-notice').getByRole('button', { name: '12', exact: true }).click();
	await shows(page, 'B2', '12');
	await choose(page, 'B2'); await page.keyboard.press('Control+x');
	await choose(page, 'D4'); await page.keyboard.press('Control+v');
	await shows(page, 'D4', '12');
	await empties(page, 'B2');
	console.log('- a cell with two entries is not cut before one is chosen');

	// ---- A number pulled out of a sum: said, not found out by chance ----
	await file('Pulled out', { A1: '1', A2: '2', A3: '4', C1: '=SUM(A1:A3)', C2: '=C1*2', E1: '=A1+D1' });
	await shows(page, 'C2', '14');
	const told = page.locator('.sheet-notice').filter({ hasText: 'C1, C2 show other results now' });
	await choose(page, 'A3'); await page.keyboard.press('Control+x');
	await choose(page, 'D9'); await page.keyboard.press('Control+v');
	await told.waitFor();
	await shows(page, 'C1', '3');
	// It waits until somebody has read it, whatever they do next.
	await choose(page, 'H1'); await page.keyboard.type('5'); await page.keyboard.press('Enter'); await shows(page, 'H1', '5');
	await told.waitFor();
	await app.picture(page, 'other-results');
	const wide = page.viewportSize(); await page.setViewportSize({ width: 390, height: 844 });
	await app.picture(page, 'other-results-narrow');
	await page.setViewportSize(wide);
	await choose(page, 'H1');
	await page.waitForTimeout(600); await page.keyboard.press('Control+z'); await empties(page, 'H1');
	await page.keyboard.press('Control+z');
	await shows(page, 'C2', '14');
	await told.waitFor({ state: 'detached' });
	// A whole list that goes with its sum is no news.
	await choose(page, 'A1');
	await drag(page, 'A1', 'A3'); await page.keyboard.press('Control+x');
	await choose(page, 'F1'); await page.keyboard.press('Control+v');
	await shows(page, 'F3', '4'); await shows(page, 'C1', '7');
	await page.waitForTimeout(1000);
	assert.equal(await page.locator('.sheet-notice').count(), 0);
	await page.keyboard.press('Control+z'); await shows(page, 'A3', '4');
	await choose(page, 'A1'); await page.keyboard.press('Control+x');
	await choose(page, 'D1'); await page.keyboard.press('Control+v');
	await page.getByText('The formula in E1 uses the cells you cut and also the place').waitFor();
	await app.picture(page, 'counted-twice');
	await shows(page, 'A1', '1');
	console.log('- a formula that shows something else after a move is named');

	// ---- Cut and put down in the same place ----
	await file('Same place', { A1: '7', B1: '=A1+1', C1: '=B1*2' });
	await choose(page, 'A3'); await page.keyboard.type('5'); await page.keyboard.press('Enter');
	await shows(page, 'A3', '5');
	await page.waitForTimeout(1000);
	await drag(page, 'A1', 'B1'); await page.keyboard.press('Control+x'); await page.keyboard.press('Control+v');
	await page.waitForTimeout(1000);
	await page.keyboard.press('Control+z');
	await empties(page, 'A3');
	await shows(page, 'C1', '16');
	console.log('- cells put down where they came from have not moved');

	// ---- What a color rule covers, by the sheet’s own rows ----
	await file('Colors', list);
	await drag(page, 'B1', 'B2');
	await page.getByRole('button', { name: 'More spreadsheet tools', exact: true }).click();
	await page.getByRole('menuitem', { name: /^Conditional formatting/ }).click();
	const rules = page.getByRole('region', { name: 'Conditional formatting', exact: true });
	await rules.getByLabel('Value', { exact: true }).fill('5');
	await rules.getByRole('button', { name: 'Add rule', exact: true }).click();
	await rules.getByText(/^B1:B2/).first().waitFor();
	await choose(page, 'B1'); await sort(page, 'Selected column: descending');
	await shows(page, 'B1', '40');
	await rules.getByText(/^B1:B2/).first().waitFor();
	const filled = async (name) => (await cell(page, name).evaluate((node) => getComputedStyle(node).backgroundColor)) === 'rgb(255, 199, 206)';
	assert.deepEqual([await filled('B1'), await filled('B2'), await filled('B3'), await filled('B4')], [false, true, false, true], 'the colored cells stay colored, wherever they are shown');
	await drag(page, 'B1', 'B2');
	await rules.getByText('the selected rows lie apart').waitFor();
	assert(await rules.getByRole('button', { name: 'Add rule', exact: true }).isDisabled());
	await app.picture(page, 'color-rule');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForTimeout(500);
	await app.picture(page, 'color-rule-narrow');
	console.log('- a color rule stays on its cells when somebody sorts');

	await page.setViewportSize({ width: 1280, height: 900 });

	// ---- Rows that lie in one block, seen in another order ----
	await file('Block', { A1: '40', A2: '20', A3: '30', A4: '10' });
	await choose(page, 'A1'); await sort(page, 'Selected column: descending');
	await shows(page, 'A2', '30');
	await cell(page, 'C6').dblclick(); await page.keyboard.type('=SUM(2*');
	await drag(page, 'A1', 'A2');
	await page.getByText('these rows lie too far apart for one formula').waitFor();
	assert.equal(await editor(page).inputValue(), '=SUM(2*', 'half a calculation is worse than none');
	await page.keyboard.press('Escape');
	await drag(page, 'A1', 'A3');
	await page.getByRole('button', { name: 'More spreadsheet tools', exact: true }).click();
	await page.getByRole('menuitem', { name: /^Conditional formatting/ }).click();
	await rules.getByText('A1:A3').first().waitFor();
	console.log('- a color rule covers all the rows somebody picked, and a sum does not double only one of them');

	// ---- Cut here, pasted on another sheet ----
	await file('Move', { A1: '7', B1: '=A1+1' });
	await choose(page, 'B1'); await page.keyboard.press('Control+x');
	await page.getByRole('button', { name: 'Add sheet', exact: true }).click();
	await page.getByRole('tab', { name: 'Sheet 2' }).click();
	await choose(page, 'C3'); await page.keyboard.press('Control+v');
	await shows(page, 'C3', '8');
	assert.equal(await bar(page), "='Sheet 1'!A1+1");
	await page.getByRole('tab', { name: 'Sheet 1' }).click();
	await choose(page, 'B1');
	assert.equal(await bar(page), '');
	console.log('- cut cells move to another sheet and keep their numbers');

	// ---- A whole table moves, and what counts with it follows ----
	await file('Table', { A1: '10', A2: '20', A3: '=SUM(A1:A2)', B6: '=A3*2' });
	await drag(page, 'A1', 'A3'); await page.keyboard.press('Control+x');
	await choose(page, 'D5'); await page.keyboard.press('Control+v');
	await shows(page, 'D7', '30');
	await shows(page, 'B6', '60');
	await choose(page, 'D7');
	assert.equal(await bar(page), '=SUM(D5:D6)');
	await choose(page, 'F5'); await page.keyboard.press('Control+v');
	await shows(page, 'F7', '30');
	await choose(page, 'F7');
	assert.equal(await bar(page), '=SUM(F5:F6)', 'pasted once more it is a copy');
	await shows(page, 'D7', '30');
	console.log('- a table that moves keeps its total');

	// ---- A row is put in between cutting and pasting ----
	await file('Between', { A1: '10', A2: '20', A3: '=SUM(A1:A2)' });
	await drag(page, 'A1', 'A3'); await page.keyboard.press('Control+x');
	await cell(page, 'A1').click({ button: 'right' });
	await page.getByRole('menuitem', { name: /^Insert row/ }).first().click();
	await choose(page, 'D6'); await page.keyboard.press('Control+v');
	await shows(page, 'D8', '30');
	console.log('- also when a row was put in before it is pasted');

	// ---- Cut from a filtered view, and pasted into a sorted one ----
	await file('Filtered', { A1: 'Food', B1: '1', A2: 'Rent', B2: '100', A3: 'Food', B3: '4', D5: '=SUM(B1:B3)', D6: '=SUM(A1:A3)' });
	const find = page.getByPlaceholder(/filter/i).first();
	await find.fill('Food');
	await cell(page, 'B3').waitFor({ state: 'detached' });
	await drag(page, 'B1', 'B2'); await page.keyboard.press('Control+x');
	await choose(page, 'F1'); await page.keyboard.press('Control+v');
	await find.fill('');
	await shows(page, 'D5', '100');
	await file('Sorted', { A1: '30', A2: '10', A3: '20', C1: '1', C2: '2', C3: '4', E5: '=SUM(C1:C3)' });
	await drag(page, 'C1', 'C3'); await page.keyboard.press('Control+x');
	await choose(page, 'A1'); await sort(page, 'Selected column: ascending');
	await shows(page, 'A1', '10');
	await choose(page, 'G1'); await page.keyboard.press('Control+v');
	await page.waitForTimeout(500);
	await shows(page, 'E5', '7');
	console.log('- a sum never counts what was not in it, whatever view somebody cuts and pastes in');

	// ---- A sort order that is kept for everybody ----
	await file('Order', { A1: '10', A2: '30', A3: '40', A4: '20', C1: '=SUM(A1:A4)' });
	await choose(page, 'A1'); await sort(page, 'Selected column: descending');
	await shows(page, 'A1', '40');
	await tool(page, 'More spreadsheet tools').click();
	await page.getByRole('menuitem', { name: 'Apply row order to everyone' }).click();
	await shows(page, 'C4', '100');
	console.log('- a sum keeps its rows in a new order');

	// ---- Rows of one sum that will lie apart: said before ----
	await file('Groups', { A1: 'Food', B1: '10', A2: 'Food', B2: '40', A3: 'Rent', B3: '20', A4: 'Rent', B4: '30', D1: '=SUM(B1:B2)' });
	await choose(page, 'B1'); await sort(page, 'Selected column: ascending');
	await shows(page, 'B2', '20');
	const keep = async () => { await tool(page, 'More spreadsheet tools').click(); await page.getByRole('menuitem', { name: 'Apply row order to everyone' }).click(); };
	const question = page.getByRole('alertdialog').filter({ hasText: 'The formula in D1' });
	await keep(); await question.waitFor();
	await app.picture(page, 'order-apart');
	await question.getByRole('button', { name: 'Cancel' }).click(); await question.waitFor({ state: 'detached' });
	await shows(page, 'D1', '50');
	await keep(); await question.getByRole('button', { name: 'Apply the order' }).click();
	await shows(page, 'D1', '30');
	await page.keyboard.press('Control+z');
	await shows(page, 'D1', '50');
	console.log('- if they will lie apart, Wabi asks first');

	// ---- A finger on a cell while a formula is written ----
	const phone = await app.tab(await app.device({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }), anna);
	await open(phone, SHEET, await create(phone, SHEET, 'Tap', { A1: '5', A2: '6', B2: '99' }));
	await cell(phone, 'B2').tap();
	await phone.locator('.sheet-formula__input').tap();
	await phone.locator('.sheet-formula__input').fill('=1+');
	await cell(phone, 'A1').tap();
	assert.equal(await bar(phone), '=1+A1');
	await cell(phone, 'A2').tap();
	assert.equal(await bar(phone), '=1+A2');
	await phone.locator('.sheet-formula__input').press('Enter');
	await shows(phone, 'B2', '7');
	await app.picture(phone, 'tap');
	console.log('- a finger puts a cell into the formula');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('sheet by hand: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
