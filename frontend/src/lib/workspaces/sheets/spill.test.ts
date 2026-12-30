import { describe, expect, test } from 'bun:test';
import { calculate } from './calculate';
import { cellKey, columnIndex, parseFormula, renderFormula, type FormulaError, type WorkbookSnapshot } from './formula';

/** One sheet; `cells` is what somebody types. Shows an area as rows of what people read. */
function sheet(cells: Record<string, string>, rows = 20, columns = 8, imported = false) {
	const page: WorkbookSnapshot['sheets'][number] = {
		id: 's', name: 'Sheet1', cells: {}, rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, position: i })), columns: Array.from({ length: columns }, (_, i) => ({ id: `c${i}`, position: i }))
	};
	const book = { sheets: [page] }, key = (address: string) => cellKey(`r${Number(address.slice(1)) - 1}`, `c${columnIndex(address[0])}`);
	for (const [address, input] of Object.entries(cells)) {
		const version = { id: address, cell: key(address), input, parents: [] as string[], ...(imported ? { imported } : {}) };
		try { page.cells[key(address)] = [input.startsWith('=') ? { ...version, expression: parseFormula(input, book, 's') } : version]; } catch (error) { page.cells[key(address)] = [{ ...version, parseError: (error as FormulaError).code }]; }
	}
	let draw = 0;
	const result = calculate(book, new Date(2026, 11, 30, 12), () => (draw = (draw + 0.37) % 1));
	const at = (address: string) => { const id = `s/${key(address)}`; return result.errors[id] ?? result.values[id] ?? null; };
	return { at, result, area: (from: string, to: string) => Array.from({ length: Number(to.slice(1)) - Number(from.slice(1)) + 1 }, (_, r) => Array.from({ length: columnIndex(to[0]) - columnIndex(from[0]) + 1 }, (_, c) => at(`${String.fromCharCode(from.charCodeAt(0) + c)}${Number(from.slice(1)) + r}`))) };
}
const LIST = { A1: 'Rent', A2: 'Food', A3: 'rent', A4: 'Fun', B1: '640', B2: '215', B3: '650', B4: '48' };

describe('a formula with several values fills the cells below and beside it', () => {
	test('UNIQUE, FILTER, SORT and plain ranges', () => {
		const { area, at, result } = sheet({ ...LIST, D1: '=UNIQUE(A1:A4)', E1: '=FILTER(A1:B4,B1:B4>100)', G1: '=SORT(B1:B4,1,-1)', D10: '=A1:A2', D14: '=B1:B4*2', E14: '=TRANSPOSE(A1:A3)', D19: '=SEQUENCE(2,3)' });
		expect(area('D1', 'D4')).toEqual([['Rent'], ['Food'], ['Fun'], [null]]);
		expect(area('E1', 'F4')).toEqual([['Rent', 640], ['Food', 215], ['rent', 650], [null, null]]);
		expect(area('G1', 'G4')).toEqual([[650], [640], [215], [48]]);
		expect(area('D10', 'D11')).toEqual([['Rent'], ['Food']]);
		expect(area('D14', 'D17')).toEqual([[1280], [430], [1300], [96]]);
		expect(area('E14', 'G14')).toEqual([['Rent', 'Food', 'rent']]);
		expect(area('D19', 'F20')).toEqual([[1, 2, 3], [4, 5, 6]]);
		expect(result.filled!['s/r1|c3']).toBe('s/r0|c3');
		expect(at('D3')).toBe('Fun');
	});
	test('a number that shows as text looks the same after it moved, and still counts', () => {
		const { area, at, result } = sheet({ A1: '1,200', A2: '2026-12-30', A3: '800', C1: '=SORT(A1:A3)', D1: '=TRANSPOSE(A1:A3)', D3: '=A1:A2', E3: '=IF(A1:A3>1000,A1:A3,"small")', F3: '=A1:A3&"!"', G3: '=A1:A3*2', H1: '=SUM(C1:C2)', H2: '=TEXTJOIN(" ",TRUE,SORT(A1:A3))' });
		expect(area('C1', 'C3')).toEqual([[800], ['1,200'], ['2026-12-30']]);
		expect(area('D1', 'F1')).toEqual([['1,200', '2026-12-30', 800]]);
		expect(area('D3', 'D4')).toEqual([['1,200'], ['2026-12-30']]);
		expect(area('E3', 'E5')).toEqual([['1,200'], ['2026-12-30'], ['small']]);
		expect(area('F3', 'F5')).toEqual([['1,200!'], ['2026-12-30!'], ['800!']]);
		expect(at('G3')).toBe(2400);
		expect(at('H1')).toBe(2000);
		expect(at('H2')).toBe('800 1,200 2026-12-30');
		expect(result.counts!['s/r1|c2']).toBe(1200);
	});
	test('other formulas read what was filled in, whatever stands first in the sheet', () => {
		const { at } = sheet({ A1: '=SUM(D1:D9)', A2: '=D3', A3: '=COUNTIF(D:D,">1")', A4: '=VLOOKUP(3,D1:D9,1,FALSE)', A5: '=INDEX(D1:D9,2)&"!"', D1: '=SEQUENCE(4)', F1: '=SORT(D1:D4,1,-1)', H1: '=F1+F4' });
		expect(['A1', 'A2', 'A3', 'A4', 'A5', 'F1', 'F4', 'H1'].map(at)).toEqual([10, 3, 3, 3, '2!', 4, 1, 5]);
	});
	test('a cell in the way is never written over', () => {
		const { at, area } = sheet({ ...LIST, D1: '=UNIQUE(A1:A4)', D3: 'mine', E1: '=SUM(D1:D4)', F1: '=IFERROR(D1,"blocked")' });
		expect(area('D1', 'D4')).toEqual([['#SPILL!'], [null], ['mine'], [null]]);
		expect([at('E1'), at('F1')]).toEqual(['#SPILL!', 'blocked']);
		// Two of them want the same cells: the first one gets them.
		const two = sheet({ A1: '=SEQUENCE(1,3)', B1: '', B2: '', C1: '', A3: '=SEQUENCE(3)', B4: '=SEQUENCE(1,2)', A5: '' });
		expect(two.area('A1', 'C5')).toEqual([[1, 2, 3], [null, null, null], [1, null, null], [2, 1, 2], [3, null, null]]);
		expect(sheet({ A19: '=SEQUENCE(5)' }).at('A19')).toBe('#SPILL!');
	});
	test('who gets a cell two formulas want does not depend on which was stored first', () => {
		const across = { D1: '=SEQUENCE(3,1,100)', C2: '=SEQUENCE(1,3,7)' }, turned = (cells: Record<string, string>) => Object.fromEntries(Object.entries(cells).reverse());
		for (const cells of [across, turned(across)]) expect(sheet(cells).area('C1', 'E3')).toEqual([[null, 100, null], ['#SPILL!', 101, null], [null, 102, null]]);
		const beside = { C1: '=SEQUENCE(2,1)', D1: '=SEQUENCE(2,1,50)', B2: '=SEQUENCE(1,2,70)', A1: '=SEQUENCE(3,1,90)', A3: '=SEQUENCE(1,2)' };
		expect(sheet(turned(beside)).area('A1', 'D3')).toEqual(sheet(beside).area('A1', 'D3'));
	});
	test('a formula that reads where it writes is a circle', () => {
		expect(sheet({ C1: '=UNIQUE(C1:C5)' }).at('C1')).toBe('#CYCLE!');
		expect(sheet({ A1: '3', C1: '=A1:A3+SUM(C2:C5)' }).at('C1')).toBe('#CYCLE!');
		expect(sheet({ A1: '3', B1: '=C2', C1: '=A1:A3+B1' }).at('C1')).toBe('#CYCLE!');
		// Below it, but out of its reach: no circle.
		const fine = sheet({ A1: '1', A2: '2', B1: '=SUM(C5:C6)', C1: '=A1:A2+B1', C5: '10' });
		expect(fine.area('C1', 'C2')).toEqual([[11], [12]]);
	});
	test('errors stay in the cells they belong to', () => {
		const { area } = sheet({ A1: '4', A2: '0', A3: 'x', C1: '=8/A1:A3', D1: '=IFERROR(8/A1:A3,"none")', E1: '=IF(A1:A3=0,"zero",A1:A3)' });
		expect(area('C1', 'E3')).toEqual([[2, 2, 4], ['#DIV/0!', 'none', 'zero'], ['#VALUE!', 'none', 'x']]);
	});
	test('a row as well as a column, and parts that were left out', () => {
		const { area, at } = sheet({ A1: '1', B1: '2', C1: '3', D1: '4', A2: 'x', B2: '', C2: 'z', A4: '=FILTER(A1:D1,A1:D1>2)', A5: '=SORTBY(A1:D1,A1:D1,-1)', A6: '=SEQUENCE(1,4,,2)', A7: '=SEQUENCE(,3)', A8: '=XLOOKUP("Eve",A2:C2,A1:C1,,0)', B8: '=XLOOKUP("z",A2:C2,A1:C1,,,)', A9: '=COUNTA(UNIQUE(A2:C2,TRUE))', B9: '=COUNTA(A2:C2)' });
		expect(area('A4', 'D7')).toEqual([[3, 4, null, null], [4, 3, 2, 1], [1, 3, 5, 7], [1, 2, 3, null]]);
		expect(['A8', 'B8', 'A9', 'B9'].map(at)).toEqual(['#N/A', 3, 3, 2]);
	});
	test('emptied cells are no cells, and worked-out lists are not mixed up', () => {
		const { at } = sheet({ A1: '10', A2: '', A3: '20', A4: '30', A5: '40', B1: '=SUBTOTAL(3,A1:A3)', B2: '=SUBTOTAL(103,A1:A3)', B3: '=COUNTA(A1:A3)', B4: '=SUBTOTAL(9,FILTER(A1:A5,A1:A5>10))', C1: '=RANK(20,A3:A5*1)', C2: '=RANK(20,A3:A5*0.5)' });
		expect(['B1', 'B2', 'B3', 'B4', 'C1', 'C2'].map(at)).toEqual([2, 2, 2, '#VALUE!', 3, 1]);
	});
	test('a list of conditions gives a list of answers', () => {
		const { area } = sheet({ ...LIST, D1: '=UNIQUE(A1:A4)', E1: '=COUNTIFS(A1:A4,D1:D3)', F1: '=SUMIFS(B1:B4,A1:A4,D1:D3)', G1: '=IFS(B1:B4>600,"big",B1:B4>100,"middle",TRUE,"small")' });
		expect(area('D1', 'G4')).toEqual([['Rent', 2, 1290, 'big'], ['Food', 1, 215, 'middle'], ['Fun', 1, 48, 'big'], [null, null, null, 'small']]);
	});
	test('a file from Excel says itself which formulas do this; the others never fill cells', () => {
		expect(sheet({ A1: '1', A2: '2', C1: '=A1:A2*2' }, 20, 8, true).area('C1', 'C2')).toEqual([['#VALUE!'], [null]]);
	});
	test('thousands of formulas that each give two values stay quick', () => {
		const cells: Record<string, string> = {}, rows = 4000;
		for (let i = 1; i <= rows; i++) { cells[`A${i}`] = `n${i}`; cells[`B${i}`] = String(i); cells[`C${i}`] = String(i * 2); cells[`E${i}`] = `=XLOOKUP(A${i},A:A,B:C)`; cells[`G${i}`] = `=E${i}+F${i}+B${rows + 1 - i}`; }
		const start = performance.now(), { at } = sheet(cells, rows);
		expect([at('E4000'), at('F4000'), at('G1'), at('G4000')]).toEqual([4000, 8000, 4003, 12001]);
		expect(performance.now() - start).toBeLessThan(5000);
	});
	test('a long column stays quick', () => {
		const cells: Record<string, string> = { C1: '=UNIQUE(A:A)', D1: '=SORT(B:B)', E1: '=SUMPRODUCT((A:A="name 3")*B:B)' };
		for (let i = 1; i <= 5000; i++) { cells[`A${i}`] = `name ${i % 50}`; cells[`B${i}`] = String(5000 - i); }
		const start = performance.now(), { at } = sheet(cells, 5000);
		expect([at('C50'), at('C51'), at('D1'), at('D5000')]).toEqual(['name 0', null, 0, 4999]);
		expect(at('E1')).toBe(Array.from({ length: 100 }, (_, i) => 5000 - (3 + i * 50)).reduce((a, b) => a + b));
		expect(performance.now() - start).toBeLessThan(3000);
	});
});

test('random numbers stay between their limits and change with every calculation', () => {
	const { at } = sheet({ A1: '=RAND()', A2: '=RANDBETWEEN(3,5)', A3: '=RANDBETWEEN(5,3)', A4: '=RAND()' });
	expect(at('A1')).not.toBe(at('A4'));
	expect([3, 4, 5]).toContain(at('A2') as number);
	expect(at('A3')).toBe('#NUM!');
});
test('LOG10 is a function and LOG10 without a bracket a cell; a part may be left out', () => {
	const book: WorkbookSnapshot = { sheets: [{ id: 's', name: 'S', cells: {}, rows: [{ id: 'r', position: 0 }], columns: [{ id: 'c', position: 0 }] }] };
	for (const text of ['=LOG10(A1)', '=IF(A1>1,,5)', '=IF(A1,1,)', '=STDEV.S(A1,2)', '=SUM()']) expect(renderFormula(parseFormula(text, book, 's'), book, 's')).toBe(text);
});
