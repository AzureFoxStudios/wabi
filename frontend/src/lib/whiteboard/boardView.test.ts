import { describe, expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Person } from './boardPeople.fixture';

// Where somebody looks, the layer they draw on and what they have selected are theirs alone. A saved board says where
// the person who saved it was, and that must not move anybody else, whatever app it comes from.

type Any = any;
const rect = (id: string, more = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, zIndex: 0, layerId: 'main', updatedAt: 1, ...more });
const HERS = { x: 300, y: -40, zoom: 0.5 };

/** A board that was left at one place, and Ann and Ben who have opened it. Ann has gone elsewhere on it since. */
async function annAndBen() {
	const all = new BoardPeople(1, { message: 50, upload: 50 });
	all.board = {
		boardId: BOARD, version: 1, elements: [rect('a'), rect('b'), rect('c')],
		layers: [{ id: 'main', name: 'Main', order: 0 }, { id: 'notes', name: 'Notes', order: 1 }, { id: 'extra', name: 'Extra', order: 2 }],
		activeLayerId: 'notes', viewport: { x: 10, y: 20, zoom: 2 }
	};
	const ann = await all.person('ann'), ben = await all.person('ben');
	for (const one of [ann, ben]) one.open();
	await all.pass();
	ann.app.boardStore.setViewport(HERS);
	ann.app.boardStore.setActiveLayerId('main');
	ann.app.boardStore.select(['a', 'b']);
	await all.pass();
	return { all, ann, ben };
}
const hers = { viewport: HERS, layer: 'main', selected: ['a', 'b'] };
const draw = (person: Person, id: string) => person.app.boardStore.addElement(rect(id, { layerId: 'extra' }));
const ids = (person: Person) => person.board().elements.map(({ id }: Any) => id).sort();

describe('the view, the layer and the selection of a person', () => {
	test('a board opens where it was left', async () => {
		const { ben } = await annAndBen();
		expect(ben.place()).toEqual({ viewport: { x: 10, y: 20, zoom: 2 }, layer: 'notes', selected: [] });
	});

	test('stay when somebody else saves', async () => {
		const { all, ann, ben } = await annAndBen();
		ben.app.boardStore.setViewport({ x: 900, y: 900, zoom: 4 });
		draw(ben, 'theirs');
		await all.pass();
		expect(all.board).toMatchObject({ viewport: { x: 900, y: 900, zoom: 4 }, activeLayerId: 'notes' });
		expect(ids(ann)).toContain('theirs');
		expect(ann.place()).toEqual(hers);
	});

	test('stay when somebody else picks a layer, and nobody is told of it', async () => {
		const { all, ann, ben } = await annAndBen();
		ben.app.boardStore.setActiveLayerId('extra');
		await all.pass();
		expect(ann.place()).toEqual(hers);
		expect([...ann.sent, ...ben.sent].filter(({ payload }) => payload.patch?.op === 'layer:select')).toEqual([]);
		// An older app does tell.
		ann.line!.say('whiteboard:patch', { patch: { op: 'layer:select', id: 'extra' } });
		await all.pass();
		expect(ann.place()).toEqual(hers);
	});

	test('stay when both save at once and one of them has to put the changes on the other board', async () => {
		const { all, ann, ben } = await annAndBen();
		draw(ann, 'hers');
		draw(ben, 'theirs');
		await all.pass();
		expect(ids(ann)).toEqual(['a', 'b', 'c', 'hers', 'theirs']);
		expect(ann.place()).toEqual(hers);
		expect(ben.place()).toEqual({ viewport: { x: 10, y: 20, zoom: 2 }, layer: 'notes', selected: [] });
	});

	test('stay when the connection goes away and comes back', async () => {
		const { all, ann, ben } = await annAndBen();
		ann.disconnect();
		draw(ben, 'theirs');
		await all.pass();
		await ann.connect();
		await all.pass();
		expect(ids(ann)).toContain('theirs');
		expect(ann.place()).toEqual(hers);
	});

	test('stay when somebody draws before the board has arrived', async () => {
		const { all, ann } = await annAndBen();
		await ann.reload();
		ann.app.boardStore.setViewport(HERS);
		ann.app.boardStore.addElement(rect('early', { layerId: undefined }));
		await all.pass();
		expect(ids(ann)).toEqual(['a', 'b', 'c', 'early']);
		expect(ann.place().viewport).toEqual(HERS);
	});

	test('stay when the server refuses a save, and what was drawn goes with the next one', async () => {
		const { all, ann, ben } = await annAndBen();
		all.refuses = 'RESTRICTED';
		draw(ann, 'refused');
		await all.pass();
		expect(ann.place()).toEqual(hers);
		all.refuses = '';
		draw(ben, 'theirs');
		await all.pass();
		draw(ann, 'next');
		await all.pass();
		expect(all.board.elements.map(({ id }: Any) => id).sort()).toEqual(['a', 'b', 'c', 'next', 'refused', 'theirs']);
		expect(ann.place()).toEqual(hers);
	});

	test('what somebody else erased is not selected any more, and a layer they erased is not drawn on', async () => {
		const { all, ann, ben } = await annAndBen();
		ben.app.boardStore.deleteElements(['a']);
		ben.app.boardStore.updateElement('b', { layerId: 'extra' });
		ben.app.boardStore.deleteLayer('main');
		await all.pass();
		expect(ann.place()).toEqual({ viewport: HERS, layer: 'notes', selected: ['b'] });
		draw(ben, 'theirs');
		await all.pass();
		expect(ann.place()).toEqual({ viewport: HERS, layer: 'notes', selected: ['b'] });
	});

	test('are there again when the board is opened a second time on the same page', async () => {
		const { all, ann, ben } = await annAndBen();
		ann.leave();
		draw(ben, 'theirs');
		await all.pass();
		ann.open();
		await all.pass();
		expect(ids(ann)).toContain('theirs');
		expect(ann.place()).toEqual({ ...hers, selected: [] });
		// A new page knows nothing of it and starts where the board was left.
		await ann.reload();
		await all.pass();
		expect(ann.place().viewport).toEqual({ x: 10, y: 20, zoom: 2 });
	});

	test('are there again at once, for somebody who draws before the board has arrived', async () => {
		const { all, ann } = await annAndBen();
		ann.leave();
		await all.pass();
		ann.open();
		expect(ann.place().viewport).toEqual(HERS);
		ann.app.boardStore.addElement(rect('early', { layerId: undefined }));
		await all.pass();
		expect(ids(ann)).toEqual(['a', 'b', 'c', 'early']);
		expect(ann.place()).toEqual({ ...hers, selected: [] });
	});

	test('are what somebody chose last, also while the board was still on its way', async () => {
		const { all, ann } = await annAndBen();
		ann.leave();
		await all.pass();
		ann.disconnect();
		await all.pass();
		// She looks elsewhere, goes away again and comes back, and all of it without a connection.
		const THERE = { x: -500, y: 0, zoom: 1 }, FURTHER = { x: -900, y: 70, zoom: 2 };
		ann.open();
		ann.app.boardStore.setViewport(THERE);
		ann.leave();
		ann.open();
		expect(ann.place().viewport).toEqual(THERE);
		ann.app.boardStore.setViewport(FURTHER);
		ann.app.boardStore.addElement(rect('away', { layerId: undefined }));
		ann.leave();
		ann.open();
		expect(ann.place().viewport).toEqual(FURTHER);
		await ann.connect();
		await all.pass();
		expect(ids(ann)).toEqual(['a', 'away', 'b', 'c']);
		expect(ann.place()).toEqual({ viewport: FURTHER, layer: 'main', selected: [] });
		// A layer she makes before the board is here is the one she goes on with.
		ann.leave();
		await all.pass();
		ann.open();
		const { id } = ann.app.boardStore.addRasterLayer('Paint');
		await all.pass();
		expect(ann.place()).toEqual({ viewport: FURTHER, layer: id, selected: [] });
	});

	test('are not there for somebody else who signs in on the same page', async () => {
		const { all, ann } = await annAndBen();
		ann.leave();
		await all.pass();
		ann.becomes(7);
		ann.open();
		await all.pass();
		expect(ann.place()).toEqual({ viewport: { x: 10, y: 20, zoom: 2 }, layer: 'notes', selected: [] });
	});
});

describe('a layer that takes no stroke', () => {
	/** A pasted picture is on a layer of its own, which is the lowest one and locked. */
	const boardWithPicture = (activeLayerId: string) => ({
		boardId: BOARD, version: 1, elements: [rect('a')],
		layers: [{ id: 'picture', name: 'Picture', order: -1, locked: true }, { id: 'main', name: 'Main', order: 0 }, { id: 'sketch', name: 'Sketch', order: 1 }],
		activeLayerId, viewport: { x: 0, y: 0, zoom: 1 }
	});

	test('is not what somebody gets when their own is deleted, on the board or away from it', async () => {
		const all = new BoardPeople(2, { message: 50, upload: 50 });
		all.board = boardWithPicture('sketch');
		const ann = await all.person('ann'), ben = await all.person('ben'), cleo = await all.person('cleo');
		for (const one of [ann, ben, cleo]) one.open();
		await all.pass();
		cleo.leave();
		await all.pass();
		expect([ann.place().layer, ben.place().layer]).toEqual(['sketch', 'sketch']);
		ben.app.boardStore.deleteLayer('sketch');
		expect(ben.place().layer).toBe('main');
		await all.pass(1000);
		expect(ann.place().layer).toBe('main');
		// The pen was down on it while it went.
		ann.app.boardStore.addElement(rect('under way', { layerId: 'sketch' }));
		await all.pass();
		expect(ben.board().elements.find(({ id }: Any) => id === 'under way')).toMatchObject({ layerId: 'main' });
		cleo.open();
		await all.pass();
		expect([ann.place().layer, cleo.place().layer]).toEqual(['main', 'main']);
	});

	test('is not where a board opens, but whoever picks one stays on it', async () => {
		const all = new BoardPeople(3, { message: 50, upload: 50 });
		all.board = boardWithPicture('picture');
		const ann = await all.person('ann'), ben = await all.person('ben');
		for (const one of [ann, ben]) one.open();
		await all.pass();
		expect(ann.place().layer).toBe('main');
		ann.app.boardStore.setActiveLayerId('picture');
		ben.app.boardStore.addElement(rect('theirs'));
		await all.pass();
		expect(ann.place().layer).toBe('picture');
	});
});
