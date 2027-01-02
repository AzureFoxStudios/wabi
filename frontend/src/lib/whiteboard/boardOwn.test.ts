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

	test('what the others saw from here and is back as it was counts as changed', () => {
		const seen = board([at(5)]), back = tellOwn(noteOwn(tellOwn(noteOwn(none, saved, seen, 1), seen), seen, saved, 2), saved);
		for (const away of [true, false]) expect(merge(back, saved, seen, away).elements).toEqual([at(0)] as Any);
	});

	test('the order somebody else chose stays, when nothing but a step back is here', () => {
		const seen = board([at(5, { zIndex: 9 })]), before = board([at(0, { zIndex: 1 })]);
		const back = noteOwn(tellOwn(noteOwn(none, before, seen, 1), seen), seen, before, 2);
		// Where it lies on the way of a drag is still hers.
		expect(merge(back, before, board([at(3, { zIndex: 4 })]), false).elements).toEqual([at(0, { zIndex: 4 })] as Any);
	});

	const layer = (more = {}) => ({ id: 'l', name: 'Paint', mode: 'raster', order: 0, opacity: 1, locked: false, ...more });
	const picture = (name: string, assetOffsetY: number, pixelHeight: number, holds?: string[]) =>
		({ assetId: name, assetUrl: `/${name}`, assetOffsetX: 10, assetOffsetY, pixelWidth: 190, pixelHeight, holds });

	test('a layer both painted on stays one layer, with one of the two pictures as a whole', () => {
		const before = board([], [layer(picture('old', 240, 40, ['old']))]);
		const mine = (holds?: string[]) => picture('mine', 240, 188, holds), theirs = (holds?: string[]) => picture('theirs', 50, 378, holds);
		for (const [here, there, taken] of [
			[mine(['old', 'mine']), theirs(['old', 'theirs']), 'theirs'], // this person's strokes go on top of it
			[mine(['old', 'mine']), theirs(['old', 'mine', 'theirs']), 'theirs'],
			[mine(['old', 'theirs', 'mine']), theirs(['old', 'theirs']), 'mine'],
			// An older app says nothing of what its picture holds, or leaves there what was said of the one before.
			[mine(['old', 'mine']), theirs(), 'theirs'],
			[mine(['old', 'mine']), theirs(['old', 'mine']), 'theirs'],
			[mine(['old', 'theirs', 'mine']), theirs(['old']), 'mine'],
			[mine(['old', 'theirs']), theirs(['old', 'theirs']), 'theirs']
		] as const) {
			const painted = board([], [layer({ ...here, name: 'Mine', locked: true })]);
			for (const away of [true, false]) {
				const merged = merge(noteOwn(none, before, painted, 1), painted, board([], [layer({ ...there, name: 'Theirs', opacity: 0.5 })]), away);
				// Of the settings the last one's count, and what only one of them changed.
				expect(merged.layers).toEqual([layer({ ...(taken === 'mine' ? here : there), name: 'Mine', locked: true, opacity: 0.5 })] as Any);
				expect(merged.both).toBe(0);
			}
		}
	});

	test('a layer with a picture stays a paint layer, also when somebody else saved it before they knew of one', () => {
		const painted = board([], [layer(picture('mine', 240, 188, ['mine']))]);
		const own = tellOwn(noteOwn(none, board([]), painted, 1), painted);
		expect(merge(own, painted, board([], [layer({ mode: 'vector', name: 'Theirs' })])).layers).toMatchObject([{ mode: 'raster', name: 'Theirs', assetId: 'mine' }] as Any);
	});

	test('a layer whose settings alone were changed here has the picture of the others', () => {
		const before = board([], [layer(picture('old', 240, 40, ['old']))]), named = board([], [layer({ ...picture('old', 240, 40, ['old']), name: 'Mine' })]);
		const theirs = picture('theirs', 50, 378, ['old', 'theirs']);
		expect(merge(noteOwn(none, before, named, 1), named, board([], [layer({ ...theirs, name: 'Theirs' })])).layers).toEqual([layer({ ...theirs, name: 'Mine' })] as Any);
		// Erased while away: what somebody else painted on it since stays.
		expect(merge(noteOwn(none, before, board([]), 1), board([]), board([], [layer(theirs)])).layers).toEqual([layer(theirs)] as Any);
		expect(merge(noteOwn(none, before, board([]), 1), board([]), before).layers).toEqual([]);
	});

	test('what others change is not taken for one’s own, and a confirmed save leaves only what came after it', () => {
		const one = noteOwn(none, saved, board([at(0, { text: 'mine' })]), 1);
		const moved = noteOthers(one, board([at(0, { text: 'mine' })]), board([at(7, { text: 'mine' })]));
		expect(merge(moved, board([at(7, { text: 'mine' })]), board([at(8)])).elements).toEqual([at(8, { text: 'mine' })] as Any);
		expect(noteOthers(one, board([at(0)]), board([])).size).toBe(0);
		const later = noteOwn(one, board([at(0, { text: 'mine' })]), board([at(0, { text: 'mine' }), { ...at(1), id: 'b' }]), 2);
		expect([...confirmOwn(later, board([at(0, { text: 'mine' })]), 1).keys()]).toEqual(['elements:b']);
	});

	test('what somebody else erased while it was changed here is nothing new, but what came back here is', () => {
		const sent = tellOwn(noteOwn(none, board([]), board([{ ...at(0), id: 'b' }]), 1), board([{ ...at(0), id: 'b' }]), 1);
		const changed = confirmOwn(noteOwn(sent, board([at(0)]), board([at(3)]), 2), board([{ ...at(0), id: 'b' } as Any]), 1);
		expect(merge(changed, board([at(3)]), board([])).elements).toEqual([]);
		const erased = tellOwn(noteOwn(none, board([at(0)]), board([]), 1), board([]), 1);
		const back = confirmOwn(noteOwn(erased, board([]), board([at(0)]), 2), board([]), 1);
		expect(merge(back, board([at(0)]), board([])).elements).toEqual([at(0)] as Any);
	});
});
