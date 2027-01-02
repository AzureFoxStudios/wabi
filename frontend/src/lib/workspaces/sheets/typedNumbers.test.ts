import { expect, test } from 'bun:test';
import { calculate } from './calculate';
import { asImported, parseFormula, renderFormula, type CellVersion, type Scalar, type WorkbookSnapshot } from './formula';

/** Column A holds `cells`, column B the formulas. */
function sheet(cells: (string | { literal: Scalar })[], formulas: string[]) {
	const book: WorkbookSnapshot = { sheets: [{ id: 's', name: 'Sheet1', cells: {}, rows: Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, position: i })), columns: [{ id: 'a', position: 0 }, { id: 'b', position: 1 }] }] };
	const put = (cell: string, version: Partial<CellVersion>) => { book.sheets[0].cells[cell] = [{ id: cell, cell, input: '', parents: [], ...version }]; };
	cells.forEach((cell, i) => put(`r${i}|a`, typeof cell === 'string' ? { input: cell } : { input: String(cell.literal), literal: cell.literal, imported: true }));
	formulas.forEach((input, i) => put(`r${i}|b`, { input, expression: parseFormula(input, book, 's') }));
	const { values, errors, counts } = calculate(book);
	return { answers: formulas.map((_, i) => errors[`s/r${i}|b`] ?? values[`s/r${i}|b`]), values, counts };
}

test('a cell shows what somebody typed and counts as its number', () => {
	const { answers, values, counts } = sheet(['1,200', '2024-06-05', '5%'], ['=A1', '=IF(TRUE,A2,"")', '=A1&" rent"', '=LEFT(A2,4)', '=A1*2', '=A1="1,200"', '=A2=A2', '=MATCH("1,200",A1:A3,0)', '=CONCAT(A1:A3)', '=IFERROR(A2,"")', '=VLOOKUP("2024-06-05",A1:A3,1,FALSE)', '=B1+1']);
	expect(answers).toEqual(['1,200', '2024-06-05', '1,200 rent', '2024', 2400, true, true, 1, '1,2002024-06-055%', '2024-06-05', '2024-06-05', 1201]);
	expect(values['s/r0|a']).toBe('1,200');
	expect(counts!['s/r0|a']).toBe(1200);
	expect(counts!['s/r0|b']).toBe(1200);
});
test('numbers from a CSV file count, codes stay text', () => {
	const csv = ['640', '215', '9', '00123'].map((literal) => ({ literal }));
	expect(sheet(csv, ['=SUM(A1:A4)', '=SUMIF(A1:A3,">100")', '=A1>A3', '=IF(A2>500,"much","little")', '=LEN(A4)']).answers).toEqual([864, 855, true, 'little', 5]);
});
test('what is text in an Excel file stays text', () => {
	expect(sheet([{ literal: '640' }, { literal: 5 }], ['=SUM(A1:A2)', '=ISTEXT(A1)']).answers).toEqual([5, true]);
});
test('a number too large to write is an error, not a silent wrong answer', () => {
	expect(sheet([], ['=1E400', '=B1>5']).answers).toEqual(['#NUM!', '#NUM!']);
});
test('a power that came from an Excel file is read again, one typed in Wabi keeps its number', () => {
	const book: WorkbookSnapshot = { sheets: [{ id: 's', name: 'Sheet1', cells: {}, rows: [{ id: 'r0', position: 0 }], columns: [{ id: 'a', position: 0 }] }] };
	const ref = { type: 'ref', sheet: 's', row: 'r0', column: 'a', absoluteRow: false, absoluteColumn: false } as const;
	// How Wabi stored =-A1^2 before: minus the power.
	const expression = { type: 'unary', op: '-', value: { type: 'binary', op: '^', left: ref, right: { type: 'value', value: 2 } } } as const;
	const version = { id: '1', cell: 'r0|b', input: '=-A1^2', parents: [], expression } as unknown as CellVersion;
	expect(renderFormula(asImported(version)!, book, 's')).toBe('=-(A1^2)');
	expect(renderFormula(asImported({ ...version, imported: true })!, book, 's')).toBe('=(-A1)^2');
});
