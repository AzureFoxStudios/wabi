import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { addChart, changeChart, chartsOf, drawn, MOST_CHARTS, removeChart, ticks } from './charts';
import { axes, initialize, insertAxis, orderedSheets, removeAxis } from './model';
import { coveredBy, placesIn } from './sharedLimits';
import type { Scalar } from './formula';

function workbook() {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const { id, value: sheet } = orderedSheets(data)[0], rows = axes(sheet, 'rows'), columns = axes(sheet, 'columns');
	const corners = { r0: rows[0].id, r1: rows[2].id, c0: columns[0].id, c1: columns[1].id };
	return { doc, data, id, sheet, rows, columns, corners };
}
const draw = (cells: Scalar[][]) => drawn(cells.length, cells[0].length, (r, c) => cells[r][c], (r, c) => String(cells[r][c] ?? ''));

test('a chart is stored with the sheet and reaches the others', () => {
	const book = workbook(), there = new Y.Doc();
	const chart = addChart(book.data, book.id, { kind: 'bar', ...book.corners }, 'me');
	changeChart(book.data, book.id, chart.id, { kind: 'line' }, 'me');
	addChart(book.data, book.id, { kind: 'pie', ...book.corners }, 'me');
	Y.applyUpdate(there, Y.encodeStateAsUpdate(book.doc));
	expect(chartsOf(orderedSheets(there.getMap('data'))[0].value).map(({ kind, order }) => [kind, order])).toEqual([['line', 0], ['pie', 1]]);
	removeChart(book.data, book.id, chart.id, 'me');
	expect(chartsOf(book.sheet).map((one) => one.kind)).toEqual(['pie']);
});
test('a chart follows its cells, and undo takes it back', () => {
	const book = workbook(), undo = new Y.UndoManager([book.data], { trackedOrigins: new Set(['me']) });
	const chart = addChart(book.data, book.id, { kind: 'bar', ...book.corners }, 'me');
	const covered = () => { const covers = coveredBy(placesIn(book.sheet), chart); return axes(book.sheet, 'rows').filter((row) => covers('rows', row.id)).length; };
	expect(covered()).toBe(3);
	insertAxis(book.data, book.id, 'rows', 1, 'somebody');
	expect(covered()).toBe(4);
	removeAxis(book.data, book.id, 'rows', book.rows[2].id, 'somebody');
	expect(covered()).toBe(3);
	undo.undo();
	expect(chartsOf(book.sheet)).toEqual([]);
});
test('no more than fit, and none over cells that are gone', () => {
	const book = workbook();
	for (let i = 0; i < MOST_CHARTS; i++) addChart(book.data, book.id, { kind: 'bar', ...book.corners }, 'me');
	expect(() => addChart(book.data, book.id, { kind: 'bar', ...book.corners }, 'me')).toThrow('office.sheets.most_charts');
	const other = workbook();
	expect(() => addChart(other.data, other.id, { kind: 'bar', ...other.corners, r1: 'gone' }, 'me')).toThrow('office.sheets.rule_gone');
});
describe('what a chart draws', () => {
	const fit = { turned: false, left: { rows: 0, columns: 0 } };
	test('names on the left, words on top, several columns; an empty month is a gap', () => {
		expect(draw([['Month', 'In', 'Out'], ['Jan', 5, 3], ['Feb', 7, null], [null, null, null], ['Mar', 'x', 2], ['Apr', null, null]])).toEqual({
			...fit, labels: ['Jan', 'Feb', 'Mar', 'Apr'], series: [{ at: 1, name: 'In', values: [5, 7, null, null] }, { at: 2, name: 'Out', values: [3, null, 2, null] }]
		});
		expect(draw([['Rent', 640], ['Food', 215.4]])).toEqual({ ...fit, labels: ['Rent', 'Food'], series: [{ at: 1, name: '', values: [640, 215.4] }] });
		// A title above it is no row of the chart.
		expect(draw([['Our year', null], ['Month', 'In'], ['Jan', null], ['Feb', 7]])).toEqual({ ...fit, labels: ['Jan', 'Feb'], series: [{ at: 1, name: 'In', values: [null, 7] }] });
	});
	test('years as names, a single column, nothing at all, too much', () => {
		expect(draw([[2025, 1], [2026, 2]]).labels).toEqual(['2025', '2026']);
		expect(draw([[4], [5]])).toEqual({ ...fit, labels: ['1', '2'], series: [{ at: 0, name: '', values: [4, 5] }] });
		expect(draw([['a', 'b'], ['c', 'd']])).toEqual({ ...fit, labels: [], series: [] });
		const many = draw(Array.from({ length: 70 }, (_, i) => [`n${i}`, i])), wide = draw(Array.from({ length: 12 }, (_, i) => [`n${i}`, ...Array.from({ length: 8 }, (_, c) => c)]));
		expect([many.labels.length, many.left.rows]).toEqual([60, 10]);
		expect([wide.series.length, wide.left]).toEqual([6, { rows: 0, columns: 2 }]);
	});
	test('twelve months side by side are a whole year', () => {
		const months = Array.from({ length: 12 }, (_, i) => `M${i + 1}`), year = draw([['', ...months], ['Rent', ...months.map((_, i) => i)], ['Food', ...months.map(() => 2)]]);
		expect(year.turned).toBe(true);
		expect(year.labels).toEqual(months);
		expect(year.series.map(({ at, name, values }) => [at, name, values.length])).toEqual([[1, 'Rent', 12], [2, 'Food', 12]]);
	});
	test('years and days on top are names, and a column of days is not drawn', () => {
		const years = draw([['', 2025, 2026], ['Rent', 640, 650], ['Food', 215, 230]]);
		expect(years.series.map(({ name }) => name)).toEqual(['2025', '2026']); expect(years.labels).toEqual(['Rent', 'Food']);
		// Numbers of about that size are numbers all the same.
		expect(draw([['Mon', 1990, 2010], ['Tue', 1950, 2005]]).labels).toEqual(['Mon', 'Tue']);
		const DAY = 46386, dated = (cells: Scalar[][]) => drawn(cells.length, cells[0].length, (r, c) => cells[r][c], (r, c) => String(cells[r][c] ?? ''), (r, c) => Number(cells[r][c]) >= DAY);
		expect(dated([['Rent', DAY, 640], ['Food', DAY + 1, 215]]).series).toEqual([{ at: 2, name: '', values: [640, 215] }]);
		expect(dated([['', DAY, DAY + 1], ['Rent', 640, 650], ['Food', 215, 230]]).series.map(({ name }) => name)).toEqual([String(DAY), String(DAY + 1)]);
		expect(dated([[DAY, 640], [DAY + 1, 215]]).labels).toEqual([String(DAY), String(DAY + 1)]);
	});
	test('round numbers along the side, with 0 among them', () => {
		expect(ticks(0, 650)).toEqual([0, 200, 400, 600, 800]);
		expect(ticks(-30, 50)).toEqual([-40, -20, 0, 20, 40, 60]);
		expect(ticks(0, 0.3)).toEqual([0, 0.1, 0.2, 0.3]);
		expect(ticks(0, 0)).toEqual([0, 0.25, 0.5, 0.75, 1]);
		for (const [low, high] of [[0, 1], [3, 97], [-1e9, 5], [0, 1e-6], [-7, -2]]) {
			const list = ticks(low, high);
			expect(list).toContain(0);
			expect(list[0]).toBeLessThanOrEqual(Math.min(0, low));
			expect(list.at(-1)!).toBeGreaterThanOrEqual(Math.max(0, high));
			expect(list.length).toBeLessThan(8);
		}
	});
});
