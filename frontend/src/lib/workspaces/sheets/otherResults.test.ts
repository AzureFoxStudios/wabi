import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { carried, followMove } from './follow';
import { cellKey, columnIndex, heads } from './formula';
import { addSheet, axes, initialize, orderedSheets, removeAxis, setCell, setCells, snapshot } from './model';
import { stillOther, toldOf } from './moves';
import { otherResults } from './otherResults';

/** Cuts and pastes as the grid does it, and gives the names of the formulas that show something else. */
function told(cells: Record<string, string>, from: string[], to: string[]): string[] {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const [{ id: sheet, value }] = orderedSheets(data), rows = axes(value, 'rows').map(({ id }) => id), columns = axes(value, 'columns').map(({ id }) => id);
	const at = (name: string) => { const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(name)!; return { sheet, row: rows[Number(row) - 1], column: columns[columnIndex(letters)] }; };
	for (const [name, input] of Object.entries(cells)) { const { row, column } = at(name); setCell(data, sheet, row, column, input, {}); }
	const before = snapshot(data), [page] = before.sheets, left = from.map(at), goals = to.map(at);
	const changes = new Map(left.map(({ row, column }) => [cellKey(row, column), { row, column, input: '' }]));
	left.forEach(({ row, column }, i) => { const [version] = heads(page.cells[cellKey(row, column)] ?? []), goal = goals[i]; changes.set(cellKey(goal.row, goal.column), { row: goal.row, column: goal.column, ...(version ? carried(version, before, page, page) : { input: '' }) }); });
	setCells(data, sheet, [...changes.values()], {});
	const { formulas, apart, twice } = followMove(snapshot(data), sheet, left, goals, before);
	expect([apart, twice]).toEqual([[], []]);
	for (const [id, list] of formulas) setCells(data, id, list, {});
	return otherResults({ before, after: snapshot(data), from: left, to: goals }).map(({ row, column }) => `${String.fromCharCode(65 + columns.indexOf(column))}${rows.indexOf(row) + 1}`).sort();
}
test('a number that leaves a sum or joins one is not left to chance', () => {
	const list = { A1: '1', A2: '2', A3: '4', H1: '=SUM(A1:A3)', H2: '=H1*2', H3: '=A1+A2' };
	expect(told({ ...list, A6: '100', A7: '200' }, ['A3'], ['A8'])).toEqual(['H1', 'H2']);
	expect(told(list, ['A3'], ['D9'])).toEqual(['H1', 'H2']);
	expect(told({ A1: '10', D1: '1', D2: '2', H1: '=SUM(D1:D5)' }, ['A1'], ['D3'])).toEqual(['H1']);
	expect(told({ A1: 'Food', A2: 'Bus', A3: 'Rent', B1: '1', B2: '2', B3: '40', B4: '99', H1: '=SUMIF(A1:A3,"Rent",B1:B3)' }, ['A3', 'B3'], ['A5', 'B5'])).toEqual(['H1']);
	expect(told({ A1: '1', A2: '2', A3: '4', B3: '=A3/SUM(A1:A3)' }, ['A3', 'B3'], ['D9', 'E9'])).toEqual(['E9']);
});
test('formulas with today or a row number are looked at as well', () => {
	expect(told({ A1: '1', A2: '2', A3: '3', B1: '10', B2: '20', B3: '30', H1: '=SUMIF(A1:A3,"<"&TODAY(),B1:B3)', H2: '=SUM(B1:B3)+ROW(A1)', H3: '=NOW()', H4: '=H3-A1' }, ['A2', 'B2'], ['E9', 'F9'])).toEqual(['H1', 'H2']);
});
test('nothing is said when everything still shows the same, wherever it stands now', () => {
	const list = { A1: '0.1', A2: '0.2', A3: '0.4', H1: '=SUM(A1:A3)', H2: '=ROW()+H1' };
	expect(told(list, ['A1', 'A2', 'A3'], ['C4', 'C5', 'C6'])).toEqual([]);
	expect(told(list, ['H1'], ['F9'])).toEqual([]);
	expect(told(list, ['H2'], ['F9'])).toEqual([]);
});
test('where something is written over, what follows from that alone is no news, and everything else is', () => {
	const list = { A1: '1', A2: '2', A3: '4', D1: 'old', D2: '5', D3: '6', H1: '=SUM(A1:A3)', H2: '=SUM(D2:D3)', H3: '=H2*2', H4: '=H1*2' };
	expect(told(list, ['A3'], ['D1'])).toEqual(['H1', 'H4']);
	expect(told(list, ['A3'], ['D2'])).toEqual(['H1', 'H4']);
	// A note in one of the cells changes nothing about a number that joins a sum.
	expect(told({ A1: '10', B1: 'x', D1: '1', D2: '2', E3: 'note', H1: '=SUM(D1:D5)' }, ['A1', 'B1'], ['D3', 'E3'])).toEqual(['H1']);
	// SUMIF adds up as many cells as it looks at, however few are named.
	expect(told({ A1: 'Food', A2: 'Bus', A3: 'Rent', B1: '1', B2: '2', B3: '40', D9: 'note', H1: '=SUMIF(A1:A3,"Rent",B1)' }, ['B3'], ['D9'])).toEqual(['H1']);
	expect(told({ A1: '1', A2: '2', A3: '3', A4: '9', H1: '=SUM(A1:A5)' }, ['A1', 'A2', 'A3'], ['A2', 'A3', 'A4'])).toEqual([]);
});
test('a circle is always news', () => {
	expect(told({ D1: '1', D2: '5', D3: '6', A4: '=SUM(D1:D3)', H5: '=A4*2' }, ['A4'], ['D2'])).toEqual(['D2', 'H5']);
});
test('ten thousand named formulas do not hold up the page', () => {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data'); initialize(data);
	const { id: sheet } = addSheet(data, 'Long', 10000, 3), book = snapshot(data), page = book.sheets.find(({ id }) => id === sheet)!, [column] = page.columns;
	const places = page.rows.map(({ id }) => ({ sheet, row: id, column: column.id }));
	for (const { row } of places) { const cell = cellKey(row, column.id); page.cells[cell] = [{ id: row, cell, input: '=1', parents: [], expression: { type: 'value', value: 1 } }]; }
	const move = { sheet, cell: cellKey(places[0].row, column.id), entry: places[0].row, went: new Map(), over: new Set<string>(), places }, start = performance.now();
	expect(stillOther([move], book).length).toBe(10000);
	expect(performance.now() - start).toBeLessThan(150);
});
test('the notice goes with a formula, and ends when the move is undone or the formula is gone', () => {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data'), origin = {}; initialize(data);
	const [{ id: sheet, value }] = orderedSheets(data), rows = axes(value, 'rows'), columns = axes(value, 'columns'), undo = new Y.UndoManager(data, { trackedOrigins: new Set([origin]), captureTimeout: 0 });
	const at = (r: number, c: number) => ({ sheet, row: rows[r].id, column: columns[c].id }), put = (place: ReturnType<typeof at>, input: string) => setCell(data, sheet, place.row, place.column, input, origin);
	const number = at(0, 0), away = at(8, 3), formula = at(0, 7), later = at(8, 5);
	put(number, '4'); put(formula, '=SUM(A1:A3)');
	const step = (from: typeof number, to: typeof number, input: string) => { const before = snapshot(data); setCells(data, sheet, [{ ...from, input: '' }, { ...to, input }], origin); return toldOf({ before, after: snapshot(data), from: [from], to: [to] })!; };
	const first = { ...step(number, away, '4'), places: [formula] };
	expect(stillOther([first], snapshot(data))).toEqual([formula]);
	const both = [first, step(formula, later, '=SUM(A1:A3)')];
	expect(stillOther(both, snapshot(data))).toEqual([later]);
	undo.undo(); expect(stillOther(both, snapshot(data))).toEqual([formula]);
	put(formula, ''); expect(stillOther(both, snapshot(data))).toEqual([]);
	undo.undo(); expect(stillOther(both, snapshot(data))).toEqual([formula]);
	removeAxis(data, sheet, 'rows', formula.row, origin); expect(stillOther(both, snapshot(data))).toEqual([]);
	undo.undo(); undo.undo(); expect(stillOther(both, snapshot(data))).toEqual([]);
	// Another formula is put down on it: that one shows what it always did.
	const other = at(4, 5); put(other, '=1+1');
	const covered = [{ ...step(away, number, '4'), places: [formula] }, step(other, formula, '=1+1')];
	expect(stillOther(covered, snapshot(data))).toEqual([]);
	undo.undo(); expect(stillOther(covered, snapshot(data))).toEqual([formula]);
});
