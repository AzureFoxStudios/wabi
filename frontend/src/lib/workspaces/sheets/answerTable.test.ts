import { describe, expect, test } from 'bun:test';
import { ANSWERS } from './answerTable';
import { calculate } from './calculate';
import { cellKey, columnIndex, parseFormula, FormulaError, type CellVersion, type WorkbookSnapshot } from './formula';
import { numberText } from './numbers';

/** One sheet of 60 rows and 26 columns, filled the way somebody types it. */
function typed(cells: Record<string, string>): WorkbookSnapshot {
	const sheet: WorkbookSnapshot['sheets'][number] = {
		id: 's', name: 'Sheet1', cells: {},
		rows: Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, position: i })), columns: Array.from({ length: 26 }, (_, i) => ({ id: `c${i}`, position: i }))
	};
	const book = { sheets: [sheet] };
	for (const [address, input] of Object.entries(cells)) {
		const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(address)!, cell = cellKey(`r${Number(row) - 1}`, `c${columnIndex(letters)}`);
		const version: CellVersion = { id: address, cell, input, parents: [] };
		if (input.startsWith('=')) {
			try { version.expression = parseFormula(input, book, 's'); } catch (error) { version.parseError = (error as FormulaError).code; }
		}
		sheet.cells[cell] = [version];
	}
	return book;
}

for (const { name, cells = {}, rows } of ANSWERS) describe(name, () => {
	const { values, errors } = calculate(typed({ ...cells, ...Object.fromEntries(rows.map(({ formula }, i) => [`Z${i + 1}`, formula])) }));
	rows.forEach(({ formula, is }, i) => test(formula, () => {
		const id = `s/${cellKey(`r${i}`, 'c25')}`, found = errors[id] ?? values[id];
		// The 15 digits people see, so 0 has to be 0 and not nearly 0.
		expect(typeof found === 'number' ? Number(numberText(found)) : found).toBe(is);
	}));
});

test('no row twice, and every other answer of LibreOffice has its reason', () => {
	const all = ANSWERS.flatMap((group) => group.rows.map((row) => `${group.name} ${row.formula}`));
	expect(new Set(all).size).toBe(all.length);
	for (const { rows } of ANSWERS) for (const row of rows) expect(row.libreOffice === undefined || (row.libreOffice !== row.is && !!row.because)).toBe(true);
	expect(Math.max(...ANSWERS.map((group) => group.rows.length))).toBeLessThanOrEqual(60);
});
