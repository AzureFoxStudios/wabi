import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { calculate } from './calculate';
import { followMove, followOrder, followRemoval, type Followed } from './follow';
import { cellKey, columnIndex } from './formula';
import { fromSheet } from './refText';
import { addSheet, axes, initialize, inputOf, orderedSheets, removeAxis, reorderRows, setCell, setCells, snapshot, versions } from './model';

function book(cells: Record<string, string>, more: Record<string, string> = {}) {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const first = orderedSheets(data)[0], second = addSheet(data, 'Other', 20, 5);
	const sheet = { 'Sheet 1': first.id, Other: second.id }, at = (name: string, on: keyof typeof sheet = 'Sheet 1') => {
		const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(name)!, own = orderedSheets(data).find(({ id }) => id === sheet[on])!.value;
		return { sheet: sheet[on], row: axes(own, 'rows')[Number(row) - 1].id, column: axes(own, 'columns')[columnIndex(letters)].id };
	};
	const put = (name: string, input: string, on?: keyof typeof sheet) => { const place = at(name, on); setCell(data, place.sheet, place.row, place.column, input, {}); };
	for (const [name, input] of Object.entries(cells)) put(name, input);
	for (const [name, input] of Object.entries(more)) put(name, input, 'Other');
	const write = (followed: Followed) => { for (const [id, list] of followed) setCells(data, id, list, {}); };
	return {
		data, at, put, write,
		text: (name: string, on?: keyof typeof sheet) => { const place = at(name, on); return inputOf(versions(orderedSheets(data).find(({ id }) => id === place.sheet)!.value, place.row, place.column)[0], snapshot(data), place.sheet); },
		value: (name: string, on?: keyof typeof sheet) => { const place = at(name, on), found = calculate(snapshot(data)), key = `${place.sheet}/${cellKey(place.row, place.column)}`; return found.errors[key] ?? found.values[key]; },
		/** Cut and paste of the plain contents, then what follows. */
		move(from: string[], to: string[], on?: keyof typeof sheet) {
			const before = snapshot(data);
			const texts = from.map((name) => this.text(name)), sources = from.map((name) => at(name)), goals = to.map((name) => at(name, on));
			from.forEach((name) => put(name, ''));
			// As the grid does it: a formula that goes to another sheet names the one it came from.
			to.forEach((name, i) => put(name, on ? fromSheet(texts[i], 'Sheet 1') : texts[i], on));
			const { formulas, apart } = followMove(snapshot(data), sources[0].sheet, sources, goals, before);
			write(formulas);
			return apart.length;
		},
		remove(kind: 'rows' | 'columns', name: string) { const place = at(name), id = kind === 'rows' ? place.row : place.column; write(followRemoval(snapshot(data), place.sheet, kind, id)); removeAxis(data, place.sheet, kind, id, {}); },
		/** "Keep this order for everybody": the rows that are there now, by number, from top to bottom. */
		order(...rows: number[]) {
			const all = axes(orderedSheets(data)[0].value, 'rows').map(({ id }) => id), ids = [...rows.map((row) => all[row - 1]), ...all.slice(rows.length)];
			const { formulas, apart } = followOrder(snapshot(data), first.id, ids);
			write(formulas);
			reorderRows(data, first.id, ids, {});
			return apart.length;
		}
	};
}
const numbers = { B1: '1', B2: '2', B3: '4', B4: '8' };

test('a formula follows the cell that was cut and pasted', () => {
	const one = book({ ...numbers, C1: '=B1*10', C2: '=$B$1+B2' }, { A1: "='Sheet 1'!B1" });
	one.move(['B1'], ['E7']);
	expect([one.text('C1'), one.text('C2'), one.text('A1', 'Other')]).toEqual(['=E7*10', '=$E$7+B2', "='Sheet 1'!E7"]);
	expect([one.value('C1'), one.value('C2'), one.value('A1', 'Other')]).toEqual([10, 3, 1]);
});
test('also onto another sheet, together with the formulas that moved', () => {
	const one = book({ ...numbers, C1: '=B1*10', D1: '=C1+B2' });
	one.move(['B1', 'C1'], ['A3', 'B3'], 'Other');
	expect(one.text('D1')).toBe("='Other'!B3+B2");
	expect(one.text('B3', 'Other')).toBe('=A3*10');
	expect(one.value('D1')).toBe(12);
});
test('a range moves as a whole, grows with an edge that is pulled on, and otherwise stays', () => {
	const whole = book({ ...numbers, C1: '=SUM(B1:B4)' });
	whole.move(['B1', 'B2', 'B3', 'B4'], ['D2', 'D3', 'D4', 'D5']);
	expect([whole.text('C1'), whole.value('C1')]).toEqual(['=SUM(D2:D5)', 15]);
	const last = book({ ...numbers, C1: '=SUM(B1:B4)' });
	last.move(['B4'], ['B6']);
	expect([last.text('C1'), last.value('C1')]).toEqual(['=SUM(B1:B6)', 15]);
	const away = book({ ...numbers, C1: '=SUM(B1:B4)' });
	away.move(['B4'], ['D9']);
	expect([away.text('C1'), away.value('C1')]).toEqual(['=SUM(B1:B4)', 7]);
	const middle = book({ ...numbers, C1: '=SUM(B1:B4)' });
	middle.move(['B2'], ['D9']);
	expect([middle.text('C1'), middle.value('C1')]).toEqual(['=SUM(B1:B4)', 13]);
	const over = book({ ...numbers, C1: '=SUM(B2:B3)' });
	over.move(['B3'], ['B1']);
	expect(over.text('C1')).toBe('=SUM(B2:B3)');
	const half = book({ ...numbers, C1: '3', D1: '=SUM(B1:C4)' });
	half.move(['B4'], ['B6']);
	expect(half.text('D1')).toBe('=SUM(B1:C4)');
});
test('a sum gets one shorter when its first or last row goes, and what counts with that very cell says so', () => {
	const one = book({ ...numbers, C5: '=SUM(B1:B4)', C6: '=SUM(B2:B4)', C7: '=B4', C8: '=SUM(B4:B1)', C9: '=SUM(4:4)' });
	one.remove('rows', 'A4');
	expect([one.text('C4'), one.text('C5'), one.value('C4'), one.value('C5'), one.value('C6'), one.text('C7')]).toEqual(['=SUM(B1:B3)', '=SUM(B2:B3)', 7, 6, '#REF!', '=SUM(B3:B1)']);
	one.remove('rows', 'A1');
	expect([one.text('C3'), one.value('C3'), one.text('C4')]).toEqual(['=SUM(B1:B2)', 6, '=SUM(B1:B2)']);
	const wide = book({ A1: '1', B1: '2', C1: '4', E2: '=SUM(A1:C1)', E3: '=SUM(A:C)' });
	wide.remove('columns', 'C1');
	expect([wide.text('D2'), wide.value('D2'), wide.text('D3'), wide.value('D3')]).toEqual(['=SUM(A1:B1)', 3, '=SUM(A:B)', 3]);
	const single = book({ B1: '1', C2: '=SUM(B1:B1)' });
	single.remove('rows', 'A1');
	expect(single.value('C1')).toBe('#REF!');
});
test('a last result from a file goes along, and formulas nobody touches are left alone', () => {
	const one = book({ ...numbers, C2: '=SUM(B2:B3)' }), place = one.at('C1'), data = one.data;
	const made = book({ C1: '=ROMAN(B1)' });
	const expression = versions(orderedSheets(one.data)[0].value, one.at('C2').row, one.at('C2').column)[0].expression!;
	expect(made.text('C1')).toBe('=ROMAN(B1)');
	setCell(data, place.sheet, place.row, place.column, '=ROMAN(SUM(B2:B3))', {}, { expression: { type: 'call', name: 'ROMAN', args: [expression] }, cached: 'VI', imported: true });
	one.put('C3', '=B1');
	const followed = followRemoval(snapshot(data), place.sheet, 'rows', one.at('B3').row).get(place.sheet)!;
	expect(followed.map(({ input }) => input).sort()).toEqual(['=ROMAN(SUM(B2:B2))', '=SUM(B2:B2)']);
	expect(followed.find(({ input }) => input.includes('ROMAN'))!.keep).toMatchObject({ cached: 'VI', imported: true });
});
test('a whole table keeps its total, wherever it goes', () => {
	const table = { A1: '10', A2: '20', A3: '=SUM(A1:A2)' };
	const here = book(table);
	here.move(['A1', 'A2', 'A3'], ['D5', 'D6', 'D7']);
	expect([here.text('D7'), here.value('D7')]).toEqual(['=SUM(D5:D6)', 30]);
	const there = book(table);
	there.move(['A1', 'A2', 'A3'], ['B2', 'B3', 'B4'], 'Other');
	expect([there.text('B4', 'Other'), there.value('B4', 'Other')]).toEqual(['=SUM(B2:B3)', 30]);
	const onto = book(table);
	onto.move(['A1', 'A2', 'A3'], ['A2', 'A3', 'A4']);
	expect([onto.text('A4'), onto.value('A4')]).toEqual(['=SUM(A2:A3)', 30]);
});
test('a sum keeps its rows when somebody keeps a sort order', () => {
	const one = book({ A1: '10', A2: '30', A3: '40', A4: '20', C1: '=SUM(A1:A4)', C6: '=SUM(A1:A4)' }, { A1: "=SUM('Sheet 1'!A1:A4)" });
	one.order(1, 4, 2, 3);
	expect([one.text('C1'), one.value('C1'), one.value('C6'), one.value('A1', 'Other')]).toEqual(['=SUM(A1:A4)', 100, 100, 100]);
	one.order(4, 3, 2, 1);
	expect([one.text('C4'), one.value('C4'), one.value('C6'), one.value('A1', 'Other')]).toEqual(['=SUM(A1:A4)', 100, 100, 100]);
});
test('a sum under its numbers goes on covering them when the order puts it on top', () => {
	const one = book({ A1: '10', A2: '30', A3: '20', A4: '=SUM(A1:A3)' });
	one.order(4, 2, 3, 1);
	expect([one.text('A1'), one.value('A1')]).toEqual(['=SUM(A2:A4)', 60]);
});
test('a sum within one row travels with it, and one over rows that now lie apart keeps its place', () => {
	const one = book({ A1: '1', B1: '2', C1: '=SUM(A1:B1)', A2: '3', B2: '4', C2: '=SUM(A2:B2)', A3: '5', A4: '7', D9: '=SUM(A1:A2)' });
	one.order(2, 3, 1, 4);
	expect([one.text('C1'), one.value('C1'), one.text('C3'), one.value('C3')]).toEqual(['=SUM(A1:B1)', 7, '=SUM(A3:B3)', 3]);
	expect([one.text('D9'), one.value('D9')]).toEqual(['=SUM(A1:A2)', 8]);
});
test('a running total adds up in the new order', () => {
	const one = book({ A1: '1', A2: '2', A3: '4', B1: '=SUM(A$1:A1)', B2: '=SUM(A$1:A2)', B3: '=SUM(A$1:A3)' });
	one.order(3, 2, 1);
	expect(['B2', 'B3'].map((name) => [one.text(name), one.value(name)])).toEqual([['=SUM(A$1:A2)', 6], ['=SUM(A$1:A3)', 7]]);
	expect(one.value('B1')).toBe(4);
});
test('nothing falls out of a sum and nothing foreign gets in when its last or first cell moves', () => {
	const gap = book({ B1: '1', B3: '4', B4: '8', C1: '=SUM(B1:B4)' });
	gap.move(['B4'], ['B2']);
	expect([gap.text('C1'), gap.value('C1')]).toEqual(['=SUM(B1:B4)', 13]);
	const lists = book({ A1: '1', A2: '2', A3: '4', A6: '100', A7: '200', C1: '=SUM(A1:A3)', C6: '=SUM(A6:A7)' });
	lists.move(['A3'], ['A8']);
	expect([lists.value('C1'), lists.value('C6')]).toEqual([3, 300]);
	const under = book({ B1: '1', B2: '2', B3: '4', B4: '=SUM(B1:B3)' });
	under.move(['B3'], ['B6']);
	expect([under.text('B4'), under.value('B4')]).toEqual(['=SUM(B1:B3)', 3]);
	const pair = book({ ...numbers, C1: '=SUM(B1:B4)' });
	pair.move(['B3', 'B4'], ['B4', 'B5']);
	expect([pair.text('C1'), pair.value('C1')]).toEqual(['=SUM(B1:B5)', 15]);
	const up = book({ B1: '1', B4: '8', C1: '=SUM(B1:B4)' });
	up.move(['B4'], ['B2']);
	expect([up.text('C1'), up.value('C1')]).toEqual(['=SUM(B1:B2)', 9]);
});
test('cells that move in a filtered or sorted view take the sum along only if they still lie together', () => {
	const cut = book({ B1: '1', B2: '100', B3: '4', D5: '=SUM(B1:B3)' });
	expect(cut.move(['B1', 'B3'], ['F1', 'F2'])).toBe(0);
	expect([cut.text('D5'), cut.value('D5')]).toEqual(['=SUM(B1:B3)', 100]);
	const hidden = book({ A1: '1', A2: '2', A3: '4', C2: '300', C4: '300', E1: '=SUM(A1:A3)' });
	expect(hidden.move(['A1', 'A2', 'A3'], ['C1', 'C3', 'C5'])).toBe(1);
	const sorted = book({ A1: '1', A2: '2', A3: '4', E1: '=SUM(A1:A3)' });
	expect(sorted.move(['A1', 'A2', 'A3'], ['C2', 'C3', 'C1'])).toBe(0);
	expect([sorted.text('E1'), sorted.value('E1')]).toEqual(['=SUM(C1:C3)', 7]);
	const free = book({ A1: '1', A2: '2', A3: '4', E1: '=SUM(A1:A3)' });
	expect(free.move(['A1', 'A2', 'A3'], ['C1', 'C3', 'C5'])).toBe(0);
	expect([free.text('E1'), free.value('E1')]).toEqual(['=SUM(C1:C5)', 7]);
	const other = book({ A1: '1', A2: '2', E1: '=SUM(A1:A2)' }, { B2: '50' });
	expect(other.move(['A1', 'A2'], ['B1', 'B3'], 'Other')).toBe(1);
});
test('empty rows are no reason for a sum to lose its rows in a new order', () => {
	const line = book({ A1: '10', A2: '30', A3: '20', A5: '=SUM(A1:A4)' });
	expect(line.order(1, 3, 2, 5, 4)).toBe(0);
	expect([line.text('A4'), line.value('A4')]).toEqual(['=SUM(A1:A3)', 60]);
	const spare = book({ A1: '10', A2: '30', A3: '20', A6: '99', C9: '=SUM(A1:A4)' });
	expect(spare.order(1, 3, 2, 6, 4, 5)).toBe(0);
	expect([spare.text('C9'), spare.value('C9')]).toEqual(['=SUM(A1:A3)', 60]);
	const room = book({ A1: '30', A2: '10', A3: '20', C9: '=SUM(A1:A6)' });
	expect(room.order(2, 3, 1)).toBe(0);
	expect(room.text('C9')).toBe('=SUM(A1:A6)');
	const top = book({ A2: '10', A3: '20', A4: '7', C9: '=SUM(A1:A3)' });
	expect(top.order(4, 1, 2, 3)).toBe(0);
	expect([top.text('C9'), top.value('C9')]).toEqual(['=SUM(A2:A4)', 30]);
});
test('a sum whose rows will lie apart is named', () => {
	const groups = book({ B1: '10', B2: '40', B3: '20', B4: '30', D1: '=SUM(B1:B2)', D3: '=SUM(B3:B4)', D9: '=SUM(B1:B4)' });
	expect(groups.order(1, 3, 4, 2)).toBe(1);
	expect([groups.value('D1'), groups.value('D2'), groups.value('D9')]).toEqual([30, 50, 100]);
});
