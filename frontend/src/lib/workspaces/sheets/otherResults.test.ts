import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { carried, followMove } from './follow';
import { cellKey, columnIndex, heads } from './formula';
import { axes, initialize, orderedSheets, setCell, setCells, snapshot } from './model';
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
test('where something is written over, only what lost a number is named', () => {
	const list = { A1: '1', A2: '2', A3: '4', D1: 'old', D2: '5', D3: '6', H1: '=SUM(A1:A3)', H2: '=SUM(D2:D3)' };
	expect(told(list, ['A3'], ['D1'])).toEqual(['H1']);
	expect(told(list, ['A3'], ['D2'])).toEqual(['H1']);
});
