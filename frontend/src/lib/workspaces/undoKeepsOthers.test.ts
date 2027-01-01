import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import * as deck from './present/model';
import * as sheet from './sheets/model';

/** Two people with the same file, and an Undo that knows only what the first one did, as in the app. */
function two(start: (data: Y.Map<unknown>) => void) {
	const mine = new Y.Doc(), theirs = new Y.Doc(), origin = {};
	start(mine.getMap('data'));
	const meet = () => { Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine)); Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs)); };
	meet();
	return { a: mine.getMap<unknown>('data'), b: theirs.getMap<unknown>('data'), origin, meet, undo: new Y.UndoManager(mine.getMap('data'), { trackedOrigins: new Set([origin]), captureTimeout: 0 }) };
}
const shown = (data: Y.Map<unknown>) => sheet.orderedSheets(data).map(({ value }) => value.get('name'));

for (const late of [false, true]) test(`undoing a new sheet leaves what somebody else wrote in it${late ? ', also when it comes in later' : ''}`, () => {
	const { a, b, origin, meet, undo } = two(sheet.initialize), id = sheet.newSheet(a, 'December', origin);
	meet();
	const there = sheet.sheets(b).get(id)!, row = sheet.axes(there, 'rows')[0].id, column = sheet.axes(there, 'columns')[0].id;
	sheet.setCell(b, id, row, column, '640', {});
	if (!late) meet();
	undo.undo(); meet();
	expect(shown(a)).toEqual(['Sheet 1']); expect(shown(b)).toEqual(['Sheet 1']);
	expect(sheet.versions(sheet.sheets(b).get(id)!, row, column)[0].input).toBe('640');
	undo.redo(); meet();
	expect(shown(b)).toEqual(['Sheet 1', 'December']);
	expect(sheet.versions(sheet.sheets(a).get(id)!, row, column)[0].input).toBe('640');
	// And from the list of removed sheets, for the one who wrote in it.
	undo.undo(); meet(); sheet.restoreSheet(b, id, {}); meet();
	expect(shown(a)).toEqual(['Sheet 1', 'December']);
});
for (const kind of ['rows', 'columns'] as const) test(`undoing a new one of the ${kind} leaves its place, so no cell points nowhere`, () => {
	const { a, b, origin, meet, undo } = two(sheet.initialize), { id, value: mine } = sheet.orderedSheets(a)[0], before = sheet.axes(mine, kind).length;
	const added = sheet.insertAxis(a, id, kind, 1, origin);
	expect(sheet.axes(mine, kind)[1].id).toBe(added);
	meet();
	const theirs = sheet.sheets(b).get(id)!, row = sheet.axes(theirs, 'rows')[kind === 'rows' ? 1 : 0].id, column = sheet.axes(theirs, 'columns')[kind === 'columns' ? 1 : 0].id;
	sheet.setCell(b, id, row, column, 'typed', {});
	undo.undo(); meet();
	for (const data of [a, b]) {
		const there = sheet.sheets(data).get(id)!;
		expect(sheet.axes(there, kind)).toHaveLength(before);
		expect((there.get(kind) as Y.Map<unknown>).has(added)).toBe(true);
		expect(sheet.recoverRemoved(there).map(({ input }) => input)).toEqual(['typed']);
	}
	undo.redo(); meet();
	expect(sheet.versions(theirs, row, column)[0].input).toBe('typed');
	expect(sheet.axes(theirs, kind)[1].id).toBe(added);
});
test('undoing a new slide leaves what somebody else wrote on it', () => {
	const { a, b, origin, meet, undo } = two(deck.initialize), id = deck.newSlide(a, { title: 'Plan', body: '' }, undefined, origin);
	meet();
	(deck.collection(b).get(id)!.get('body') as Y.Text).insert(0, 'Our idea');
	undo.undo(); meet();
	expect(deck.readSlides(b)).toHaveLength(1);
	undo.redo(); meet();
	for (const data of [a, b]) expect(deck.readSlides(data).map(({ title, body }) => [title, body]).at(-1)).toEqual(['Plan', 'Our idea']);
	undo.undo(); meet();
	// Whoever wrote on it can bring it back without the other one's Redo.
	expect(deck.removedSlides(b)).toEqual([{ id, title: 'Plan' }]);
	deck.restoreSlide(b, id); meet();
	for (const data of [a, b]) expect(deck.readSlides(data).map(({ title, body }) => [title, body]).at(-1)).toEqual(['Plan', 'Our idea']);
	expect(deck.removedSlides(a)).toEqual([]);
});
test('one Undo takes back one new thing, and nothing older', () => {
	const { a, origin, undo } = two(sheet.initialize), { id, value } = sheet.orderedSheets(a)[0], row = sheet.axes(value, 'rows')[0].id, column = sheet.axes(value, 'columns')[0].id;
	sheet.setCell(a, id, row, column, 'first', origin);
	sheet.insertAxis(a, id, 'rows', 1, origin);
	sheet.newSheet(a, 'December', origin);
	undo.undo(); expect(shown(a)).toEqual(['Sheet 1']); expect(sheet.axes(value, 'rows')).toHaveLength(101);
	undo.undo(); expect(sheet.axes(value, 'rows')).toHaveLength(100); expect(sheet.versions(value, row, column)[0].input).toBe('first');
	undo.undo(); expect(sheet.versions(value, row, column)).toEqual([]);
});
test('sheets that were undone don’t use up the places for sheets', () => {
	const { a, origin, undo } = two(sheet.initialize);
	for (let i = 0; i < 40; i++) { sheet.newSheet(a, `Try ${i}`, origin); expect(shown(a)).toEqual(['Sheet 1', `Try ${i}`]); undo.undo(); }
	expect(sheet.sheets(a).size).toBe(20);
	// One somebody wrote in keeps its place, also when it was removed.
	for (const { value } of [...sheet.sheets(a)].map(([, value]) => ({ value })).filter(({ value }) => value.get('removed'))) (value.get('ops') as Y.Map<unknown>).set('x', { cell: 'a|b', input: '1', parents: [] });
	expect(() => sheet.newSheet(a, 'One more', origin)).toThrow();
});
test('nor do they when a formula of a file, kept as text, names them', () => {
	const { a, origin, undo } = two(sheet.initialize);
	(sheet.orderedSheets(a)[0].value.get('ops') as Y.Map<unknown>).set('x', { id: 'x', cell: 'a|b', input: "=SUM({1,2}*'Notes'!A1)", cached: 3, parents: [] });
	for (let i = 0; i < 40; i++) { sheet.newSheet(a, 'Notes', origin); undo.undo(); }
	expect(sheet.sheets(a).size).toBe(20);
	expect(shown(a)).toEqual(['Sheet 1']);
});
test('a new slide nobody wrote on is not on the list of removed ones', () => {
	const { a, origin, undo } = two(deck.initialize);
	deck.newSlide(a, {}, undefined, origin); undo.undo();
	expect(deck.removedSlides(a)).toEqual([]);
});
test('a spreadsheet is never left without a sheet', () => {
	const { a, b, origin, meet, undo } = two(sheet.initialize), first = sheet.orderedSheets(a)[0], row = sheet.axes(first.value, 'rows')[0].id, column = sheet.axes(first.value, 'columns')[0].id;
	sheet.setCell(a, first.id, row, column, 'rent', {});
	sheet.newSheet(a, 'December', origin); meet();
	sheet.removeSheet(b, first.id, {}); meet();
	undo.undo(); meet();
	for (const data of [a, b]) expect(shown(data)).toEqual(['Sheet 1']);
	// It can be written in, and stays when another one comes.
	sheet.setCell(b, first.id, row, column, 'food', {});
	sheet.newSheet(b, 'January', {}); meet();
	for (const data of [a, b]) expect(shown(data)).toEqual(['Sheet 1', 'January']);
});
