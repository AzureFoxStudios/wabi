import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { calculate } from './calculate';
import { carried, followMove, followOrder, followRemoval, type Followed } from './follow';
import { cellKey, columnIndex, heads, type CellVersion } from './formula';
import { rehearse } from './rehearsal';
import { limitTo } from './sharedLimits';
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
		/** As it comes out of a file. */
		file(name: string, kept: Partial<CellVersion>, on?: keyof typeof sheet) { const place = at(name, on); setCell(data, place.sheet, place.row, place.column, kept.input ?? '', {}, { imported: true, ...kept }); },
		text: (name: string, on?: keyof typeof sheet) => { const place = at(name, on); return inputOf(versions(orderedSheets(data).find(({ id }) => id === place.sheet)!.value, place.row, place.column)[0], snapshot(data), place.sheet); },
		value: (name: string, on?: keyof typeof sheet) => { const place = at(name, on), found = calculate(snapshot(data)), key = `${place.sheet}/${cellKey(place.row, place.column)}`; return found.errors[key] ?? found.values[key]; },
		/** Cut and paste of the plain contents, then what follows. */
		move(from: string[], to: string[], on?: keyof typeof sheet) {
			const before = snapshot(data);
			const sources = from.map((name) => at(name)), goals = to.map((name) => at(name, on)), page = (place: { sheet: string }) => before.sheets.find(({ id }) => id === place.sheet)!;
			// As the grid does it.
			const goes = sources.map((place) => { const [version] = heads(page(place).cells[cellKey(place.row, place.column)] ?? []); return version ? carried(version, before, page(place), page(goals[0])) : { input: '' }; });
			from.forEach((name) => put(name, ''));
			setCells(data, goals[0].sheet, goals.map((place, i) => ({ row: place.row, column: place.column, ...goes[i] })), {});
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
test('an empty sum stays empty in a new order', () => {
	const one = book({ B3: '50', D9: '=SUM(B1:B2)' });
	expect(one.order(3, 2, 1)).toBe(0);
	expect([one.text('D9'), one.value('D9')]).toEqual(['=SUM(B2:B3)', 0]);
	const wide = book({ B1: '1', B3: '1', B4: '50', D9: '=SUM(A1:A3)', A4: '7' });
	expect(wide.order(1, 4, 2, 3)).toBe(1);
});
test('ranges that are read row by row follow a new order together, or Wabi asks', () => {
	const names = { A1: 'Food', A2: 'Rent', A3: 'Zoo', B2: '20' };
	for (const formula of ['=SUMIF(A1:A2,"Rent",B1:B2)', '=SUMIF(A1:A2,"Rent",B1)', '=SUMIFS(B1:B2,A1:A2,"Rent")', '=INDEX(B1:B2,MATCH("Rent",A1:A2,0))', '=XLOOKUP("Rent",A1:A2,B1:B2)']) {
		const one = book({ ...names, D9: formula });
		expect([formula, one.value('D9')]).toEqual([formula, 20]);
		expect([formula, one.order(3, 2, 1), one.value('D9')]).toEqual([formula, 0, 20]);
	}
	// The second range starts one row further down: no order keeps those pairs.
	const crooked = book({ A1: 'Food', A2: 'Rent', B2: '5', B3: '20', D9: '=SUMIF(A1:A2,"Rent",B2:B3)' });
	expect(crooked.order(3, 2, 1)).toBe(1);
	const still = book({ A1: 'Food', A2: 'Rent', B2: '5', B3: '20', A6: '2', A7: '1', D9: '=SUMIF(A1:A2,"Rent",B2:B3)' });
	expect(still.order(1, 2, 3, 4, 5, 7, 6)).toBe(0);
});
test('… and a move', () => {
	const table = { A1: 'Food', A2: 'Rent', A3: 'Bus', B1: '10', B2: '20', B3: '40' };
	for (const formula of ['=SUMIF(A1:A3,"Rent",B1:B3)', '=SUMIF(A1:A3,"Rent",B1)', '=INDEX(A1:B3,MATCH("Rent",A1:A3,0),2)']) {
		const one = book({ ...table, D9: formula });
		expect([formula, one.move(['A1', 'B1', 'A2', 'B2', 'A3', 'B3'], ['F4', 'G4', 'F5', 'G5', 'F6', 'G6']), one.value('D9')]).toEqual([formula, 0, 20]);
		const away = book({ ...table, D9: formula });
		expect([formula, away.move(['A1', 'B1', 'A2', 'B2', 'A3', 'B3'], ['B2', 'C2', 'B3', 'C3', 'B4', 'C4'], 'Other'), away.value('D9')]).toEqual([formula, 0, 20]);
	}
	const alone = book({ ...table, D9: '=SUMIF(A1:A3,"Rent",B1:B3)' });
	expect([alone.move(['B1', 'B2', 'B3'], ['F4', 'F5', 'F6']), alone.text('D9'), alone.value('D9')]).toEqual([0, '=SUMIF(A1:A3,"Rent",F4:F6)', 20]);
	// Pasted into a sorted view: the amounts would lie in another order than the names.
	for (const formula of ['=SUMIF(A1:A3,"Rent",B1:B3)', '=SUMIF(A1:A3,"Rent",B1)']) {
		const mixed = book({ ...table, D9: formula });
		expect([formula, mixed.move(['B1', 'B2', 'B3'], ['F2', 'F3', 'F1'])]).toEqual([formula, 1]);
	}
	const both = book({ ...table, D9: '=SUMIF(A1:A3,"Rent",B1:B3)' });
	expect([both.move(['A1', 'B1', 'A2', 'B2', 'A3', 'B3'], ['F2', 'G2', 'F3', 'G3', 'F1', 'G1']), both.value('D9')]).toEqual([0, 20]);
});
test('a sum follows everything that was in it, and takes its empty cells along', () => {
	const one = book({ A1: '1', A2: '2', C1: '=SUM(A1:A3)', C2: '=SUM(A1:A2)' });
	expect(one.move(['A1', 'A2'], ['D1', 'D2'])).toBe(0);
	expect([one.text('C1'), one.value('C1'), one.text('C2')]).toEqual(['=SUM(D1:D3)', 3, '=SUM(D1:D2)']);
	const middle = book({ A2: '2', C1: '=SUM(A1:A3)' });
	expect([middle.move(['A2'], ['D5']), middle.text('C1'), middle.value('C1')]).toEqual([0, '=SUM(D4:D6)', 2]);
	const edge = book({ A2: '2', C1: '=SUM(A1:A3)' });
	expect([edge.move(['A2'], ['D1']), edge.text('C1'), edge.value('C1')]).toEqual([0, '=SUM(D1:D1)', 2]);
	const beside = book({ A1: '1', A2: '2', D3: '9', C1: '=SUM(A1:A3)' });
	expect([beside.move(['A1', 'A2'], ['D1', 'D2']), beside.text('C1'), beside.value('C1')]).toEqual([0, '=SUM(D1:D2)', 3]);
});
test('a cut cell stays what it was', () => {
	const one = book({ D1: '=SUM(A1:A3)', D2: '=ISTEXT(B1)' });
	one.file('A1', { input: '640', literal: '640' }); one.file('A2', { input: '5', literal: 5 });
	expect(one.value('D1')).toBe(5);
	one.move(['A1'], ['B1']);
	expect([one.text('B1'), one.value('B1'), one.value('D2')]).toEqual(['640', '640', true]);
	one.move(['B1'], ['B1'], 'Other');
	expect([one.text('D2'), one.value('B1', 'Other')]).toEqual(["=ISTEXT('Other'!B1)", '640']);
	// A CSV file knows only texts, and its numbers count.
	const list = book({ D1: '=A1*2' });
	list.file('A1', { input: '640', literal: '640' }); list.file('A5', { input: '=1+1', literal: '=1+1' }); list.file('A1', { input: '1', literal: 1 }, 'Other');
	expect(list.value('D1')).toBe(1280);
	list.move(['A1', 'A5'], ['B1', 'B2'], 'Other');
	expect([list.value('D1'), list.value('B2', 'Other')]).toEqual([1280, '=1+1']);
	const old = book({ A1: '3' }), place = old.at('A1'), expression = { type: 'call' as const, name: 'CUBEVALUE', args: [{ type: 'ref' as const, ...place, absoluteRow: false, absoluteColumn: false }] };
	old.file('B1', { input: '=CUBEVALUE(A1)', expression, cached: 77 });
	old.move(['B1'], ['B4']);
	const goal = old.at('B4'), [version] = versions(orderedSheets(old.data)[0].value, goal.row, goal.column);
	expect([version.cached, version.imported, version.input]).toEqual([77, true, '=CUBEVALUE(A1)']);
});
test('cells put down where they came from have not moved', () => {
	const one = book({ ...numbers, C1: '=B1*2' }), place = one.at('B1');
	expect(followMove(snapshot(one.data), place.sheet, [place], [place])).toEqual({ formulas: new Map(), apart: [] });
});
test('thousands of running totals follow without counting every cell of each', () => {
	const doc = new Y.Doc(), data = doc.getMap<unknown>('data');
	initialize(data);
	const { id, value } = orderedSheets(data)[0], rows = value.get('rows') as Y.Map<unknown>, count = 4000;
	doc.transact(() => { for (let i = 100; i < count; i++) rows.set(`r${i}`, { id: `r${i}`, position: i }); });
	const line = axes(value, 'rows'), columns = axes(value, 'columns');
	const ref = (r: number, fixed: boolean) => ({ type: 'ref' as const, sheet: id, row: line[r].id, column: columns[0].id, absoluteRow: fixed, absoluteColumn: false });
	setCells(data, id, line.flatMap((row, r) => [
		{ row: row.id, column: columns[0].id, input: '1' },
		{ row: row.id, column: columns[1].id, input: `=SUM(A$1:A${r + 1})`, keep: { expression: { type: 'call' as const, name: 'SUM', args: [{ type: 'range' as const, from: ref(0, true), to: ref(r, false) }] } } }
	]), {});
	const before = snapshot(data), start = performance.now();
	followMove(before, id, [{ row: line[0].id, column: columns[0].id }], [{ sheet: id, row: line[0].id, column: columns[5].id }]);
	followMove(before, id, line.slice(0, 1000).map((row) => ({ row: row.id, column: columns[0].id })), line.slice(0, 1000).map((row) => ({ sheet: id, row: row.id, column: columns[5].id })));
	expect(performance.now() - start).toBeLessThan(5000);
});
test('a change that would stop halfway changes nothing, and one that no longer fits its server neither', () => {
	const one = book({ A1: '1' }), place = one.at('A1'), was = JSON.stringify(snapshot(one.data));
	const twice = (data: Y.Map<unknown>) => { setCell(data, place.sheet, place.row, place.column, '2', {}); setCell(data, place.sheet, place.row, place.column, 'x'.repeat(9000), {}); };
	expect(() => rehearse(one.data, false, twice, new Error('full'))).toThrow('cell_long');
	limitTo(one.data, null);
	expect(() => rehearse(one.data, true, (data) => setCell(data, place.sheet, place.row, place.column, '2', {}), new Error('full'))).not.toThrow();
	expect(() => rehearse(one.data, true, (data) => setCell(data, place.sheet, place.row, place.column, '=TODAY()', {}), new Error('full'))).toThrow('functions');
	const many = (data: Y.Map<unknown>) => { (orderedSheets(data)[0].value.get('ops') as Y.Map<unknown>).set('many', Array(300_000).fill(0)); };
	expect(() => rehearse(one.data, true, many, new Error('full'))).toThrow('full');
	expect(() => rehearse(one.data, false, many, new Error('full'))).not.toThrow();
	expect(JSON.stringify(snapshot(one.data))).toBe(was);
});
test('the newer functions and whole columns keep their pairs as well', () => {
	const table = { A1: 'Food', A2: 'Rent', A3: 'Bus', B1: '10', B2: '20', B3: '40' };
	for (const formula of ['=SUMPRODUCT((A1:A3="Rent")*B1:B3)', '=SUM(FILTER(B1:B3,A1:A3="Rent"))', '=SUMIF(A:A,"Rent",B:B)', '=INDEX(B:B,MATCH("Rent",A:A,0))']) {
		const order = book({ ...table, D9: formula });
		expect([formula, order.value('D9')]).toEqual([formula, 20]);
		expect([formula, order.order(3, 2, 1), order.value('D9')]).toEqual([formula, 0, 20]);
	}
	for (const formula of ['=SUMPRODUCT((A1:A3="Rent")*B1:B3)', '=SUM(FILTER(B1:B3,A1:A3="Rent"))']) {
		const moved = book({ ...table, D9: formula });
		expect([formula, moved.move(['B1', 'B2', 'B3'], ['F4', 'F5', 'F6']), moved.value('D9')]).toEqual([formula, 0, 20]);
		const mixed = book({ ...table, D9: formula });
		expect([formula, mixed.move(['B1', 'B2', 'B3'], ['F2', 'F3', 'F1'])]).toEqual([formula, 1]);
	}
});
test('an imported formula moves to another sheet without turning its texts into words', () => {
	const one = book({});
	one.file('A1', { input: '640', literal: '640' }, 'Other');
	one.put('D2', "=SUM('Other'!A1:A2)");
	expect(one.value('D2')).toBe(640);
	one.file('B1', { input: '=1+1', expression: { type: 'binary', op: '+', left: { type: 'value', value: 1 }, right: { type: 'value', value: 1 } }, cached: 2 });
	one.move(['B1'], ['B5'], 'Other');
	expect([one.value('B5', 'Other'), one.value('D2')]).toEqual([2, 640]);
	const odd = book({ A1: '1' });
	odd.file('B1', { input: '=A1#', parseError: '#UNSUPPORTED!', cached: 9 });
	odd.move(['B1'], ['B3']);
	const goal = odd.at('B3'), [version] = versions(orderedSheets(odd.data)[0].value, goal.row, goal.column);
	expect([version.cached, version.parseError, version.imported]).toEqual([9, '#UNSUPPORTED!', true]);
});
