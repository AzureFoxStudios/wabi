import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { calculate } from './calculate';
import { followMove } from './follow';
import { cellKey, columnIndex } from './formula';
import { axes, initialize, orderedSheets, setCell, setCells, snapshot } from './model';
import { otherResults, shownBefore } from './otherResults';

/** Cuts and pastes as the grid does it, and gives the names of the formulas that show something else. */
function told(cells: Record<string, string>, from: string[], to: string[]): string[] | null {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const [{ id: sheet, value }] = orderedSheets(data), rows = axes(value, 'rows').map(({ id }) => id), columns = axes(value, 'columns').map(({ id }) => id);
	const at = (name: string) => { const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(name)!; return { sheet, row: rows[Number(row) - 1], column: columns[columnIndex(letters)] }; };
	for (const [name, input] of Object.entries(cells)) { const { row, column } = at(name); setCell(data, sheet, row, column, input, {}); }
	const before = snapshot(data), left = from.map(at), goals = to.map(at), shown = shownBefore(before, calculate(before), left, goals);
	const changes = new Map(left.map((place) => [cellKey(place.row, place.column), { ...place, input: '' }]));
	from.forEach((name, i) => changes.set(cellKey(goals[i].row, goals[i].column), { ...goals[i], input: cells[name] ?? '' }));
	setCells(data, sheet, [...changes.values()], {});
	for (const [id, list] of followMove(snapshot(data), sheet, left, goals, before).formulas) setCells(data, id, list, {});
	return shown && otherResults(shown, calculate(snapshot(data))).map(({ row, column }) => `${String.fromCharCode(65 + columns.indexOf(column))}${rows.indexOf(row) + 1}`).sort();
}
test('a number that leaves a sum is not lost without a word', () => {
	const list = { A1: '1', A2: '2', A3: '4', H1: '=SUM(A1:A3)', H2: '=H1*2', H3: '=A1+A2' };
	expect(told({ ...list, A6: '100', A7: '200' }, ['A3'], ['A8'])).toEqual(['H1', 'H2']);
	expect(told(list, ['A3'], ['D9'])).toEqual(['H1', 'H2']);
	expect(told({ A1: 'Food', A2: 'Bus', A3: 'Rent', B1: '1', B2: '2', B3: '40', B4: '99', H1: '=SUMIF(A1:A3,"Rent",B1:B3)' }, ['A3', 'B3'], ['A5', 'B5'])).toEqual(['H1']);
});
test('nothing is said when everything still shows the same, wherever it stands now', () => {
	const list = { A1: '0.1', A2: '0.2', A3: '0.4', H1: '=SUM(A1:A3)', H2: '=ROW(A1)+H1' };
	expect(told(list, ['A1', 'A2', 'A3'], ['C4', 'C5', 'C6'])).toEqual([]);
	expect(told(list, ['H1'], ['F9'])).toEqual([]);
	// Something was written over, so other results are no surprise.
	expect(told(list, ['A3'], ['A1'])).toBeNull();
});
