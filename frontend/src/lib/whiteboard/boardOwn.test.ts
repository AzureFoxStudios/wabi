import { describe, expect, test } from 'bun:test';
import { confirmOwn, mergeOwn, noteOthers, noteOwn, tellOwn, type OwnChanges, type SharedBoard } from './boardOwn';

type Any = any;
const board = (elements: Any[], layers: Any[] = []): SharedBoard => ({ elements, layers, canvasBgColor: '#fff', policy: {} as Any });
const at = (x: number, more = {}) => ({ id: 'a', type: 'rect', x, y: 0, text: '', ...more });
const none: OwnChanges = new Map();
const merge = (own: OwnChanges, mine: SharedBoard, theirs: SharedBoard, away = true) => mergeOwn(own, mine, theirs, away, () => 'copy');

describe('putting unconfirmed changes back on the board of the server', () => {
	const saved = board([at(0)]);

	test('while everybody is connected a thing being moved never becomes two', () => {
		// Somebody else saves with where it was a moment ago.
		const mine = board([at(9)]);
		const merged = merge(noteOwn(none, saved, mine, 1), mine, board([at(5)]), false);
		expect([merged.elements, merged.both]).toEqual([[at(9)] as Any, 0]);
	});

	test('one’s own earlier step, saved by somebody else before the connection broke, is no second version', () => {
		const seen = board([at(5)]), mine = board([at(9)]);
		const own = noteOwn(tellOwn(noteOwn(none, saved, seen, 1), seen), seen, mine, 2);
		const merged = merge(own, mine, board([at(5, { text: 'theirs' })]));
		expect([merged.elements, merged.both]).toEqual([[at(9, { text: 'theirs' })] as Any, 0]);
	});

	test('what somebody else did after seeing it stays', () => {
		const seen = board([at(5)]);
		const own = tellOwn(noteOwn(none, saved, seen, 1), seen);
		expect(merge(own, seen, board([at(20)])).elements).toEqual([at(20)] as Any);
		// A new one too, which the server never confirmed.
		const drawn = tellOwn(noteOwn(none, board([]), seen, 1), seen);
		expect(merge(drawn, seen, board([at(20)])).elements).toEqual([at(20)] as Any);
	});

	test('something erased here that somebody else worked on meanwhile stays', () => {
		const own = noteOwn(none, saved, board([]), 1);
		expect(merge(own, board([]), saved).elements).toEqual([]);
		expect(merge(own, board([]), board([at(0, { zIndex: 4 })])).elements).toEqual([]);
		expect(merge(own, board([]), board([at(0, { text: 'theirs' })])).elements).toEqual([at(0, { text: 'theirs' })] as Any);
	});

	test('a layer both painted on is there twice, its other settings are the last one’s', () => {
		const layer = (more = {}) => ({ id: 'l', name: 'Paint', mode: 'raster', order: 0, assetUrl: '/old', ...more });
		const before = board([], [layer()]);
		const named = board([], [layer({ name: 'Mine' })]);
		expect(merge(noteOwn(none, before, named, 1), named, board([], [layer({ name: 'Theirs', assetUrl: '/theirs' })])).layers).toEqual([layer({ name: 'Mine', assetUrl: '/theirs' })] as Any);
		const painted = board([], [layer({ assetUrl: '/mine' })]);
		const merged = merge(noteOwn(none, before, painted, 1), painted, board([], [layer({ assetUrl: '/theirs' })]));
		expect(merged.layers).toEqual([layer({ assetUrl: '/theirs' }), layer({ id: 'copy', assetUrl: '/mine' })] as Any);
	});

	test('what others change is not taken for one’s own, and a confirmed save leaves only what came after it', () => {
		const one = noteOwn(none, saved, board([at(0, { text: 'mine' })]), 1);
		const moved = noteOthers(one, board([at(0, { text: 'mine' })]), board([at(7, { text: 'mine' })]));
		expect(merge(moved, board([at(7, { text: 'mine' })]), board([at(8)])).elements).toEqual([at(8, { text: 'mine' })] as Any);
		expect(noteOthers(one, board([at(0)]), board([])).size).toBe(0);
		const later = noteOwn(one, board([at(0, { text: 'mine' })]), board([at(0, { text: 'mine' }), { ...at(1), id: 'b' }]), 2);
		expect([...confirmOwn(later, board([at(0, { text: 'mine' })]), 1).keys()]).toEqual(['elements:b']);
	});
});
