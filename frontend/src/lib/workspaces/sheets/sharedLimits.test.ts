import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { CellVersion, Expr } from './formula';
import { addCfRule, addSheet, axes, cellKey, initialize, orderedSheets, removeAxis, removeSheet, reorderRows, setCell, setCells, setStyle, styleOf, versions, type CellStyle } from './model';
import { addChart } from './charts';
import { asOneStep } from './rehearsal';
import { admitRoom, dropIdleStyles, fitsShared, limitTo, NotTaken, placesIn, protectedUnder, refusedIn, takesTimes, whatIsLeft, type Places, type Takes } from './sharedLimits';

const NEWEST: Takes = new Set(['functions', 'underline', 'color', 'colorRules', 'times', 'whole', 'charts']), OLDER: Takes = new Set(), SILENT: Takes = null;
function workbook(...takes: [] | [Takes]) {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	if (takes.length) limitTo(data, takes[0]);
	const { id, value: sheet } = orderedSheets(data)[0], rows = axes(sheet, 'rows'), columns = axes(sheet, 'columns');
	const at = (r: number, c: number) => ({ row: rows[r].id, column: columns[c].id });
	return {
		data, id, sheet, rows, columns, at,
		type: (r: number, c: number, input: string) => setCell(data, id, at(r, c).row, at(r, c).column, input, 'test'),
		paint: (r: number, c: number, patch: CellStyle) => setStyle(data, id, [at(r, c)], patch, 'test'),
		rule: () => addCfRule(data, id, { r0: rows[0].id, r1: rows[1].id, c0: columns[0].id, c1: columns[0].id, op: 'gt', a: '1', fill: '#ffc7ce' }, 'test'),
		state: () => JSON.stringify(data.toJSON()),
		style: (r: number, c: number) => styleOf(sheet, at(r, c).row, at(r, c).column)
	};
}
/** Refused before anything changed, and why. */
function refused(book: ReturnType<typeof workbook>, change: () => unknown): NotTaken {
	const before = book.state();
	let thrown: unknown;
	try { change(); } catch (error) { thrown = error; }
	expect(thrown).toBeInstanceOf(NotTaken);
	expect(book.state()).toBe(before);
	return thrown as NotTaken;
}
const sum = (terms: number) => '=' + Array(terms).fill('A1').join('+');

describe('a shared spreadsheet takes only what its server knows', () => {
	test('a private one takes everything', () => {
		const book = workbook();
		book.type(0, 1, '=VLOOKUP(1,A1:B3,2,FALSE)');
		book.type(1, 1, sum(200));
		book.paint(0, 0, { underline: true, color: '#9c0006' });
		book.rule();
		expect(book.style(0, 0)).toEqual({ underline: true, color: '#9c0006' });
	});
	test('an older server gets the first functions and nothing newer', () => {
		const book = workbook(OLDER);
		book.type(0, 1, '=IF(SUM(A1:A3)>1,ROUND(A1,2),0)');
		book.paint(0, 0, { bold: true, fill: '#ffffff' });
		expect(refused(book, () => book.type(0, 2, '=IF(A1>1,VLOOKUP(1,A1:B3,2,FALSE),0)'))).toMatchObject({ what: 'functions', name: 'VLOOKUP', answered: true });
		expect(refused(book, () => setCells(book.data, book.id, [{ ...book.at(5, 5), input: '1' }, { ...book.at(6, 5), input: '=TODAY()' }], 'test'))).toMatchObject({ what: 'functions', name: 'TODAY' });
		expect(refused(book, () => book.paint(0, 0, { underline: true }))).toMatchObject({ what: 'underline', answered: true });
		expect(refused(book, () => book.paint(0, 0, { color: '#9c0006' }))).toMatchObject({ what: 'color' });
		expect(refused(book, book.rule)).toMatchObject({ what: 'colorRules' });
		expect(refused(book, () => addChart(book.data, book.id, { kind: 'bar', r0: book.rows[0].id, r1: book.rows[1].id, c0: book.columns[0].id, c1: book.columns[1].id }, 'test'))).toMatchObject({ what: 'charts' });
		expect(refused(book, () => book.type(0, 2, '=SUM(A:A)'))).toMatchObject({ what: 'whole', answered: true });
		expect(refused(book, () => book.paint(0, 0, { format: 'time' }))).toMatchObject({ what: 'times' });
		// A look that is refused takes the number beside it along: neither half is written.
		expect(refused(book, () => setCell(book.data, book.id, book.at(3, 0).row, book.at(3, 0).column, '0.5', 'test', undefined, undefined, { format: 'datetime' }))).toMatchObject({ what: 'times' });
		expect([takesTimes(book.data), takesTimes(workbook(NEWEST).data), takesTimes(workbook().data)]).toEqual([false, true, true]);
	});
	test('what Wabi cannot read is stored as it was typed, so it goes to every server', () => {
		const book = workbook(OLDER);
		book.type(0, 1, '=FOO(1)');
		expect([...(book.sheet.get('ops') as Y.Map<CellVersion>).values()][0]).toMatchObject({ input: '=FOO(1)', parseError: '#UNSUPPORTED!' });
	});
	test('"Clear formatting" works on an older server too, and leaves out the words it does not know', () => {
		const book = workbook(OLDER);
		book.paint(0, 0, { bold: true });
		book.paint(0, 0, { bold: false, underline: false, color: '' });
		expect(book.style(0, 0)).toEqual({ bold: false });
	});
	test('before the server has ever answered, the newer things wait', () => {
		const book = workbook(SILENT);
		expect(refused(book, () => book.type(0, 1, '=TODAY()'))).toMatchObject({ what: 'functions', answered: false });
		limitTo(book.data, NEWEST);
		book.type(0, 1, '=TODAY()');
		book.paint(0, 0, { underline: true, color: '#9c0006' });
		book.rule();
	});
	test('a formula longer than any server takes stays out, in pieces of any kind', () => {
		const book = workbook(NEWEST);
		book.type(0, 1, sum(49));
		expect(refused(book, () => book.type(0, 2, sum(50)))).toMatchObject({ what: 'long' });
		const nested = (depth: number) => '='.concat('ABS('.repeat(depth), 'A1', ')'.repeat(depth));
		book.type(1, 1, nested(29));
		expect(refused(book, () => book.type(1, 2, nested(30)))).toMatchObject({ what: 'long' });
		const one: Expr = { type: 'value', value: 1 }, wide = (parts: number): Expr => ({ type: 'call', name: 'SUM', args: Array(parts - 1).fill(one) });
		expect([fitsShared(wide(512)), fitsShared(wide(513))]).toEqual([true, false]);
	});
});

describe('before a private spreadsheet is shared', () => {
	const words = (book: ReturnType<typeof workbook>, takes: Takes) => refusedIn(book.data, takes).map((item) => `${item.what} ${item.name}`.trim());
	test('everything the server would stumble over is named once, history and removed sheets included', () => {
		const book = workbook();
		book.type(0, 1, '=VLOOKUP(1,A1:B3,2,FALSE)');
		book.type(0, 1, '7');
		book.type(1, 1, '=IFERROR(VLOOKUP(1,A1:B3,2,FALSE),0)');
		const second = addSheet(book.data, 'Second', 1, 1);
		setStyle(book.data, second.id, [{ row: axes(second.sheet, 'rows')[0].id, column: axes(second.sheet, 'columns')[0].id }], { color: '#9c0006' }, 'test');
		removeSheet(book.data, second.id, 'test');
		book.rule();
		book.type(2, 1, '=IF(A1>1,SUM(A:A),0)');
		book.paint(2, 0, { format: 'datetime' });
		expect(words(book, OLDER).sort()).toEqual(['color', 'colorRules', 'functions IFERROR', 'functions VLOOKUP', 'times', 'whole']);
		expect(words(book, NEWEST)).toEqual([]);
	});
	test('an underline that was taken off again is no obstacle', () => {
		const book = workbook();
		book.paint(0, 0, { bold: true, underline: true });
		expect(words(book, OLDER)).toEqual(['underline']);
		book.paint(0, 0, { underline: false, color: '' });
		expect(words(book, OLDER)).toEqual([]);
		dropIdleStyles(book.data, NEWEST, 'test');
		expect(book.style(0, 0)).toEqual({ bold: true, underline: false, color: '' });
		dropIdleStyles(book.data, OLDER, 'test');
		expect(book.style(0, 0)).toEqual({ bold: true });
	});
	test('a formula that is too long says where it is', () => {
		const book = workbook();
		book.type(6, 1, sum(60));
		book.type(6, 1, '=1');
		book.type(7, 1, sum(60));
		expect(words(book, NEWEST)).toEqual(['long Sheet 1, B7']);
		removeAxis(book.data, book.id, 'rows', book.rows[6].id, 'test');
		expect(words(book, NEWEST)).toEqual(['long Sheet 1']);
	});
});

describe('a colour rule over a protected range belongs to the owner', () => {
	const book = workbook(), row = (n: number) => book.rows[n].id, column = (n: number) => book.columns[n].id;
	const range = { rows: [row(2)], columns: [column(1)] };
	const rule = (r0: number, r1: number, c0 = 1, c1 = 1) => ({ r0: row(r0), r1: row(r1), c0: column(c0), c1: column(c1) });
	test('whichever corners it was drawn from', () => {
		const here = placesIn(book.sheet);
		for (const over of [rule(2, 2), rule(4, 1), rule(0, 99, 0, 5), rule(2, 2, 3, 0)]) expect(protectedUnder(here, over, range)).toBe(`${row(2)}|${column(1)}`);
		for (const beside of [rule(0, 1), rule(3, 4), rule(2, 2, 2, 3), { ...rule(2, 2), r0: 'gone' }]) expect(protectedUnder(here, beside, range)).toBe('');
	});
	test('also when a new order would move the protected row into it, or a corner was removed', () => {
		const here = placesIn(book.sheet), moved: Places = (kind, id) => id === row(2) ? 0.5 : here(kind, id);
		expect(protectedUnder(moved, rule(0, 1), range)).not.toBe('');
		expect(protectedUnder(moved, rule(1, 3), range)).toBe('');
		removeAxis(book.data, book.id, 'rows', row(1), 'test');
		expect(protectedUnder(placesIn(book.sheet), rule(1, 3), range)).not.toBe('');
	});
	test('every row of the range counts, and a removed one no longer', () => {
		const wide = { rows: [row(5), row(6), row(7)], columns: [column(1)] }, here = placesIn(book.sheet);
		const under = protectedUnder(here, rule(7, 9), wide);
		expect(under).toBe(`${row(7)}|${column(1)}`);
		expect(protectedUnder((kind, id) => id === row(6) ? 7.5 : here(kind, id), rule(7, 9), wide)).not.toBe(under);
		removeAxis(book.data, book.id, 'rows', row(7), 'test');
		expect(protectedUnder(placesIn(book.sheet), rule(7, 9), whatIsLeft(book.sheet, wide))).toBe('');
	});
});
test('the traces of many kept orders count, and a change that was tried out is not stopped by what Undo holds on to', () => {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const sheet = addSheet(data, 'Long', 10000, 2).id;
	limitTo(data, null);
	const ids = axes(orderedSheets(data).find(({ id }) => id === sheet)!.value, 'rows').map(({ id }) => id), size = () => Y.encodeStateAsUpdate(doc).byteLength;
	let orders = 0;
	expect(() => { for (; orders < 200; orders++) { ids.reverse(); reorderRows(data, sheet, ids, {}); admitRoom(data); } }).toThrow('full');
	expect(size()).toBeLessThan(12_000_000);
	expect(orders).toBeGreaterThan(20);
	const origin = {}, undo = new Y.UndoManager(data, { trackedOrigins: new Set([origin]) }), [first] = orderedSheets(data), place = { row: axes(first.value, 'rows')[0].id, column: axes(first.value, 'columns')[0].id };
	const twice = (book: Y.Map<unknown>) => { for (const input of ['1', '2']) setCells(book, first.id, [{ ...place, input }], origin); };
	expect(() => asOneStep(data, undo, origin, 2, twice)).toThrow('full');
	asOneStep(data, undo, origin, 2, twice, true);
	expect(versions(first.value, place.row, place.column).map(({ input }) => input)).toEqual(['2']);
	expect(() => admitRoom(data)).toThrow('full');
}, 60_000);
