import { describe, expect, test } from 'bun:test';
import { calculate } from './calculate';
import { cellKey, parseFormula, renderFormula, shiftFormula, type Expr, type Ref, type WorkbookSnapshot } from './formula';
import * as Y from 'yjs';
import { addSheet, axes, formatValue, setCell, setStyle, shownLook, snapshot, styleOf, type CellStyle } from './model';
import { shiftFormulaText } from './refText';
import { editInput, editText, isoText, resultFormat, understand, wayOf, wayOfList } from './typing';

const US = wayOf('en-US'), GB = wayOf('en-GB'), ES = wayOf('es-ES'), MX = wayOf('es-MX'), TH = wayOf('th'), YEAR = 2026;
const DAY = 46386; // 30 December 2026
const typed = (text: string, way = GB, style?: CellStyle, times = true) => understand(text, way, style, times, YEAR);

describe('days', () => {
	test('written the way of the person’s language', () => {
		for (const text of ['30/12/2026', '30-12-2026', '30.12.2026', '30/12/26', '2026-12-30', '30 Dec 2026', '30 december 2026', 'Dec 30, 2026', '12/30/2026']) expect(typed(text)).toEqual({ input: String(DAY), style: { format: 'date' } });
		for (const text of ['12/30/2026', '30/12/2026', '12-30-2026', 'December 30, 2026']) expect(typed(text, US).input).toBe(String(DAY));
		for (const text of ['30/12/2026', '30 dic 2026', '30 de diciembre de 2026']) expect(typed(text, ES).input).toBe(String(DAY));
		for (const text of ['30/12/2026', '30/12/2569', '30/12/69', '30 ธ.ค. 2569', '30 ธันวาคม 2026', '2569-12-30']) expect(typed(text, TH).input).toBe(String(DAY));
		// The same text is two different days.
		expect(Number(typed('3/4/2026', GB).input) - Number(typed('3/4/2026', US).input)).toBe(30);
	});
	test('what is no day stays what it is', () => {
		for (const text of ['31/2/2026', '32/13/2026', '1/2', '30/12', '1-2-3', '10/20/30/40', '3 apples 2026', '99/99/2026', '30/12-2026', '1/1/1899']) expect(typed(text)).toEqual({ input: text });
	});
});
test('parts, money and long numbers', () => {
	expect(typed('5%')).toEqual({ input: '0.05', style: { format: 'percent' } });
	expect(typed('7 %').input).toBe('0.07');
	expect(typed('12.345%')).toEqual({ input: '0.12345', style: { format: 'percent', precision: 3 } });
	expect(typed('$5')).toEqual({ input: '5', style: { format: 'currency', currency: 'USD' } });
	for (const [text, input, currency] of [['-$5.50', '-5.50', 'USD'], ['€1,234.5', '1234.5', 'EUR'], ['฿20', '20', 'THB'], ['20 บาท', '20', 'THB'], ['20 THB', '20', 'THB'], ['GBP 7', '7', 'GBP'], ['5 €', '5', 'EUR']]) expect(typed(text)).toEqual({ input, style: { format: 'currency', currency } });
	expect(typed('$5', MX).style?.currency).toBe('MXN');
	expect(typed('1.234,50 €', ES)).toEqual({ input: '1234.50', style: { format: 'currency', currency: 'EUR' } });
	expect(typed('1,234')).toEqual({ input: '1234', style: { format: 'number' } });
	expect(typed('1,234,567.891')).toEqual({ input: '1234567.891', style: { format: 'number', precision: 3 } });
	for (const text of ['$', '5$5', '100 CAT', '1,23', '12,34,567', '%', '5%%', 'USD', '1,5', 'A$', '1..2', '1.2.3']) expect(typed(text)).toEqual({ input: text });
});
test('what a bank says for money that went out', () => {
	for (const [text, input] of [['(500)', '-500'], ['(1,234.50)', '-1234.50'], ['($5.00)', '-5.00'], ['1,234.50-', '-1234.50'], ['(5%)', '-0.05'], ['(0)', '0']]) expect(typed(text).input).toBe(input);
	expect(typed('($5.00)').style).toEqual({ format: 'currency', currency: 'USD' });
	for (const text of ['(-5)', '()', '(12:30)', '(30/12/2026)', '(Rent)', '5-', '10-12', '(5) 6', '(081)', '(0812345678)', '( 081 )']) expect(typed(text)).toEqual({ input: text });
});
test('a comma for decimals where people write it that way, and a point everywhere', () => {
	expect(typed('1,5', ES)).toEqual({ input: '1.5' });
	expect(typed('1.5', ES)).toEqual({ input: '1.5' });
	expect(typed('1.234', ES)).toEqual({ input: '1234', style: { format: 'number' } });
	expect(typed('1.234,5', ES).input).toBe('1234.5');
	expect(typed('5,5 %', ES).input).toBe('0.055');
	expect(typed('.5')).toEqual({ input: '0.5' });
	expect(typed('+7')).toEqual({ input: '7' });
});
test('phone numbers, versions and birthdays', () => {
	for (const way of [US, GB, ES, TH]) {
		for (const text of ['612 345 678', '+34 612 345 678', '+66 812 345 678', '081 234 5678', '2.4.10', '1.10.22']) expect(typed(text, way)).toEqual({ input: text });
		expect(typed('+66812345678', way)).toEqual({ input: "'+66812345678" });
	}
	// Beside a sign it is an amount.
	expect(typed('1 234,50 €', ES).input).toBe('1234.50');
	expect(typed('1 234 %').input).toBe('12.34');
	const year = (text: string, way = GB) => new Date((Number(typed(text, way).input) - 25569) * 86400000).getUTCFullYear();
	expect(['5/6/70', '5/6/47', '5/6/46', '5/6/26', '5/6/00'].map((text) => year(text))).toEqual([1970, 1947, 2046, 2026, 2000]);
	expect(['5/6/69', '5/6/70', '5/6/26'].map((text) => year(text, TH))).toEqual([2026, 2027, 2026]);
});
test('a pasted column is read one way', () => {
	const read = (list: string[], way = GB) => list.map((text) => typed(text, wayOfList(list, way)).input), day = (iso: string) => typed(iso).input;
	// The first line alone would be the 3rd of April here.
	expect(read(['3/4/2026', '3/30/2026'])).toEqual([day('2026-03-04'), day('2026-03-30')]);
	expect(read(['3/4/2026', '30/3/2026'], US)).toEqual([day('2026-04-03'), day('2026-03-30')]);
	expect(read(['3/4/2026', '5/6/2026'])).toEqual([day('2026-04-03'), day('2026-06-05')]);
	// Neither order fits both: what can't be a day in one's own way stays text.
	expect(read(['30/3/2026', '3/30/2026'])).toEqual([day('2026-03-30'), '3/30/2026']);
	expect(read(['3/30/2026'])).toEqual([day('2026-03-30')]);
	expect(read(['1.125', '1.25'], ES)).toEqual(['1.125', '1.25']);
	expect(read(['1.125', '2.250'], ES)).toEqual(['1125', '2250']);
	expect(read(['1,125', '1,25', 'total'])).toEqual(['1.125', '1.25', 'total']);
	expect(read(['1.234,50', '7'])).toEqual(['1234.50', '7']);
});
test('thousands and phone numbers of other countries', () => {
	const IN = wayOf('en-IN');
	expect(typed('12,34,567', IN).input).toBe('1234567');
	expect(typed('1,234,567', IN).input).toBe('1234567');
	expect(typed('₹12,34,567.50')).toEqual({ input: '1234567.50', style: { format: 'currency', currency: 'INR' } });
	expect(typed('12,34,567').input).toBe('12,34,567');
	expect(typed('+1234567').input).toBe('+1234567'.slice(1));
	expect(typed('+66812345678').input).toBe("'+66812345678");
	expect(typed('+66812345678', GB, { format: 'number' }).input).toBe('66812345678');
	for (const space of [' ', '\u00a0', '\u202f']) expect(typed(`612${space}345${space}678`).input).toBe(`612${space}345${space}678`);
	expect(typed('1\u202f234,5', wayOf('fr-FR')).input).toBe('1234.5');
	expect(typed('01-02-03').input).toBe('01-02-03');
	// A birthday in 2535, and this year written the other way.
	expect(typed('30/12/35', TH).input).toBe(typed('1992-12-30').input);
	expect(typed('30/12/26', TH).input).toBe(String(DAY));
});
test('somebody’s bold at the same moment doesn’t take the format of what was typed', () => {
	const mine = new Y.Doc(), theirs = new Y.Doc(), data = mine.getMap<unknown>('data');
	data.set('sheets', new Y.Map());
	const { id, sheet } = addSheet(data, 'Sheet 1', 1, 1), row = axes(sheet, 'rows')[0].id, column = axes(sheet, 'columns')[0].id, all = () => ({ data: theirs.getMap<unknown>('data'), at: [{ row, column }] });
	Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
	setCell(data, id, row, column, String(DAY), 'me', undefined, undefined, { format: 'date' });
	setStyle(all().data, id, all().at, { bold: true }, 'them');
	Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs));
	Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
	for (const doc of [mine, theirs]) {
		const here = doc.getMap<unknown>('data'), found = (here.get('sheets') as Y.Map<Y.Map<unknown>>).get(id)!, look = shownLook(styleOf(found, row, column), snapshot(here).sheets[0].cells[cellKey(row, column)]);
		expect(look.format).toBe('date');
	}
	// Somebody who wants the plain number gets it.
	setStyle(data, id, all().at, { format: 'general' }, 'me');
	expect(shownLook(styleOf(sheet, row, column), snapshot(data).sheets[0].cells[cellKey(row, column)]).format).toBe('general');
});
test('times, and a time on a day', () => {
	expect(typed('12:30')).toEqual({ input: String(12.5 / 24), style: { format: 'time' } });
	expect(typed('9:05 pm').input).toBe(String((21 * 60 + 5) / 1440));
	expect(typed('12:00 AM').input).toBe('0');
	expect(typed('26:15').input).toBe(String(26.25 / 24));
	expect(typed('30/12/2026 6:00')).toEqual({ input: String(DAY + 0.25), style: { format: 'datetime' } });
	expect(typed('2026-12-30T18:00').input).toBe(String(DAY + 0.75));
	for (const text of ['12:75', '13:00 pm', '12:3', '30/12/2026 26:00']) expect(typed(text)).toEqual({ input: text });
	// A server that can't keep a time gets the text, as before.
	expect(typed('12:30', GB, {}, false)).toEqual({ input: '12:30' });
});
test('what was plain before stays plain', () => {
	for (const text of ['', '5', '-1.25', '1e5', 'hello', "'5%", "'30/12/2026", '=A1+1', 'TRUE', '007', '0812345678', 'A-12', 'Room 5']) expect(typed(text)).toEqual({ input: text });
	expect(typed('4111111111111111234')).toEqual({ input: "'4111111111111111234" });
	// In a cell marked as text nothing is changed.
	expect(typed('30/12/2026', GB, { format: 'text' })).toEqual({ input: '30/12/2026' });
});
test('a cell for text keeps a number as text, and nobody sees how', () => {
	const style: CellStyle = { format: 'text' };
	for (const text of ['640', '1,200', '50%', '2026-12-30', 'TRUE', '1e5']) {
		expect(typed(text, GB, style)).toEqual({ input: `'${text}` });
		expect(editInput(`'${text}`, text, style, GB)).toBe(text);
	}
	expect(typed('=A1', GB, style)).toEqual({ input: '=A1' });
	// This one somebody typed themselves: without it, it would be a formula.
	expect(editInput("'=A1", '=A1', style, GB)).toBe("'=A1");
	expect(editInput("'640", '640', {}, GB)).toBe("'640");
});
test('the format somebody chose stays, unless what they type says otherwise', () => {
	expect(typed('1,234', GB, { format: 'currency', currency: 'EUR' })).toEqual({ input: '1234' });
	expect(typed('€7', GB, { format: 'currency', currency: 'EUR' })).toEqual({ input: '7' });
	expect(typed('€7', GB, { format: 'currency' }).style).toEqual({ format: 'currency', currency: 'EUR' });
	expect(typed('5%', GB, { format: 'currency' }).style).toEqual({ format: 'percent' });
	expect(typed('7', GB, { format: 'percent' })).toEqual({ input: '0.07' });
	expect(typed('0.1', GB, { format: 'percent' })).toEqual({ input: '0.1' });
	expect(typed('30/12/2026', GB, { format: 'datetime' })).toEqual({ input: String(DAY) });
});
test('the editor shows what somebody typed, and typing it again gives the same', () => {
	const cases: [number, CellStyle, string, string, string][] = [
		[DAY, { format: 'date' }, '30/12/2026', '12/30/2026', '30/12/2026'], [0.05, { format: 'percent' }, '5%', '5%', '5%'], [0.125, { format: 'percent' }, '12.5%', '12.5%', '12,5%'],
		[1234.5, { format: 'currency', currency: 'EUR' }, '1234.5', '1234.5', '1234,5'], [12.5 / 24, { format: 'time' }, '12:30', '12:30', '12:30'], [26.25 / 24, { format: 'time' }, '26:15', '26:15', '26:15'],
		[DAY + 0.25, { format: 'datetime' }, '30/12/2026 6:00', '12/30/2026 6:00', '30/12/2026 6:00'], [0.1 + 0.2, {}, '0.3', '0.3', '0,3'], [-3, { format: 'date' }, '-3', '-3', '-3']
	];
	for (const [value, style, gb, us, es] of cases) for (const [way, text] of [[GB, gb], [US, us], [ES, es]] as const) {
		expect(editText(value, style, way)).toBe(text);
		expect(Math.abs(Number(understand(text, way, style, true, YEAR).input) - value)).toBeLessThan(1e-9);
	}
	expect(editText(DAY, { format: 'date' }, TH)).toBe('30/12/2026');
});
test('every number of a small grid survives being opened and closed again', () => {
	for (const way of [US, GB, ES, MX, TH]) for (const format of ['general', 'number', 'currency', 'percent', 'date', 'time', 'datetime'] as const)
		for (const value of [0, 1, -1, 0.5, 1.5, 1234, 1234.5, -0.07, 1e-7, 1e21, 46386, 46386.75, 0.9999999]) {
			const again = Number(understand(editText(value, { format }, way), way, { format }, true, YEAR).input);
			expect([way.tag, format, value, Math.abs(again - value) <= Math.abs(value) * 1e-9 + 1e-9]).toEqual([way.tag, format, value, true]);
		}
});
test('a value as people read it', () => {
	const tidy = (text: string) => text.replaceAll(/\s/g, ' ');
	expect(tidy(formatValue(DAY, { format: 'date' }, 'en-GB'))).toBe('30 Dec 2026');
	expect(tidy(formatValue(DAY, { format: 'date' }, 'th'))).toContain('2026');
	expect(formatValue(26.25 / 24, { format: 'time' })).toBe('26:15');
	expect(tidy(formatValue(DAY + 0.25, { format: 'datetime' }, 'en-GB'))).toBe('30 Dec 2026 6:00');
	expect(formatValue(1234.5, { format: 'currency' })).toBe('$1,234.50');
	expect(tidy(formatValue(1234.5, { format: 'currency', currency: 'EUR' }, 'de-DE'))).toBe('1.234,50 €');
	expect(formatValue(1.5, {}, 'es-ES')).toBe('1,5');
	expect(formatValue(1.5, {})).toBe('1.5');
	expect(formatValue('30/12/2026', { format: 'date' })).toBe('30/12/2026');
	expect([isoText(DAY, false), isoText(DAY + 0.25, true)]).toEqual(['2026-12-30', '2026-12-30 06:00']);
});

/** Three columns and `rows` rows; `cells` by address. */
function book(cells: Record<string, string>, rows = 4): WorkbookSnapshot {
	const sheet: WorkbookSnapshot['sheets'][number] = { id: 's', name: 'Budget', cells: {}, rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, position: i })), columns: ['a', 'b', 'c'].map((id, position) => ({ id, position })) };
	const result: WorkbookSnapshot = { sheets: [sheet, { ...sheet, id: 't', name: 'Next year', cells: {} }] };
	for (const [address, input] of Object.entries(cells)) {
		const cell = cellKey(`r${Number(address.slice(1)) - 1}`, address[0].toLowerCase());
		sheet.cells[cell] = [{ id: address, cell, input, parents: [], ...(input.startsWith('=') ? { expression: parseFormula(input, result, 's') } : {}) }];
	}
	return result;
}
describe('whole columns and rows', () => {
	const at = (b: WorkbookSnapshot, address: string) => { const { values, errors } = calculate(b), id = `s/${cellKey(`r${Number(address.slice(1)) - 1}`, address[0].toLowerCase())}`; return errors[id] ?? values[id]; };
	test('they add up, also what is added below later', () => {
		const b = book({ A1: 'Rent', B1: '640', B2: '215.4', C1: '=SUM(B:B)', C2: '=SUM(1:1)', C3: '=COUNTIF(A:A,"rent")', C4: '=SUM($A:B)' });
		expect([at(b, 'C1'), at(b, 'C3'), at(b, 'C4')]).toEqual([855.4, 1, 855.4]);
		// Row 1 holds C1, which doesn't look at row 1, so there is no circle.
		expect(at(b, 'C2')).toBe(640 + 855.4);
		b.sheets[0].rows.push({ id: 'new', position: 9 });
		b.sheets[0].cells[cellKey('new', 'b')] = [{ id: 'x', cell: cellKey('new', 'b'), input: '10', parents: [] }];
		expect(at(b, 'C1')).toBe(865.4);
		// The first row can go without taking the formula with it.
		b.sheets[0].rows.shift();
		expect(calculate(b).values[`s/${cellKey('r3', 'c')}`]).toBe(225.4);
	});
	test('a column that adds up itself is a circle', () => expect(at(book({ B1: '1', B2: '=SUM(B:B)' }), 'B2')).toBe('#CYCLE!'));
	test('written back as typed, in every place of a formula', () => {
		const b = book({});
		for (const text of ['=SUM(A:A)', '=SUM($A:$C)', '=SUM(2:3)', '=SUM($1:$1)', "=SUM('Next year'!B:B)", '=VLOOKUP(A1,A:C,2,FALSE)', '=SUM(A:A)/COUNT(B1:B3)']) expect(renderFormula(parseFormula(text, b, 's'), b, 's')).toBe(text);
		for (const text of ['=SUM(A:Z)', '=SUM(9:9)']) expect(() => parseFormula(text, b, 's')).toThrow('#REF!');
	});
	test('a copy moves with its cell', () => {
		expect(shiftFormulaText('=SUM(A:A)+SUM($A:B)+SUM(2:2)&"A:A"', 1, 1)).toBe('=SUM(B:B)+SUM($A:C)+SUM(3:3)&"A:A"');
		expect(shiftFormulaText('=SUM(A:A)', 0, -1)).toBe('=SUM(#REF!)');
		expect(shiftFormulaText('=SUM(A1:B2)', 1, 1)).toBe('=SUM(B2:C3)');
		const b = book({});
		expect(renderFormula(shiftFormula(parseFormula('=SUM(A:A)', b, 's'), b, 2, 1), b, 's')).toBe('=SUM(B:B)');
	});
	test('a page that only knows corners still has a range', () => {
		const range = (parseFormula('=SUM(B:B)', book({}), 's') as Expr & { type: 'call' }).args[0] as Expr & { type: 'range' };
		expect([range.whole, range.from.row, range.to.row, range.from.column, range.to.column]).toEqual(['columns', 'r0', 'r3', 'b', 'b']);
	});
});
test('a new formula looks like the cells it uses', () => {
	const looks: Record<string, CellStyle> = { a: { format: 'currency', currency: 'EUR' }, b: { format: 'date' }, c: { format: 'time' } };
	const b = book({}), look = (text: string): CellStyle | null => resultFormat(parseFormula(text, b, 's'), (ref: Ref) => looks[ref.column]);
	const euro: CellStyle = { format: 'currency', currency: 'EUR' };
	for (const text of ['=SUM(A1:A3)', '=A1+5', '=A1*2', '=2*A1', '=A1/3', '=-A1', '=SUM(A:A)', '=IF(A1>5,A1,0)', '=ROUND(A1,2)', '=SUMIF(B1:B3,">0",A1:A3)', '=MAX(A1:A3)', '=INDEX(A1:A3,2)']) expect([text, look(text)]).toEqual([text, euro]);
	for (const text of ['=INDEX(A1:B3,2,2)', '=OFFSET(A1,0,1)']) expect([text, look(text)]).toEqual([text, null]);
	for (const text of ['=B1+7', '=TODAY()', '=EDATE(B1,1)', '=MIN(B1:B3)']) expect([text, look(text)]).toEqual([text, { format: 'date' }]);
	for (const text of ['=B1-B2', '=A1/A2', '=COUNT(A1:A3)', '=A1*A2', '=LEN(A1)', '=A1>5', '=A1&"x"', '=5+5', '=YEAR(B1)']) expect([text, look(text)]).toEqual([text, null]);
	// How many amounts there are is not an amount.
	expect(['=SUBTOTAL(9,A1:A3)', '=SUBTOTAL(3,A1:A3)', '=SUBTOTAL(102,B1:B3)'].map(look)).toEqual([euro, null, null]);
	expect(look('=B1+C1')).toEqual({ format: 'datetime' });
	expect(look('=NOW()')).toEqual({ format: 'datetime' });
});
