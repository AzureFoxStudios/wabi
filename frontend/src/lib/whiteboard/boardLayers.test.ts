import { describe, expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Person } from './boardPeople.fixture';
import { renderLayersWithBlend } from './boardRenderer';
import { MAX_WHITEBOARD_LAYERS } from './layers';

// What somebody put on a layer is still there after the next save, however many layers the board has.

type Any = any;
const rect = (id: string, layerId: string) => ({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, zIndex: 0, layerId, updatedAt: 1 });

/** A board with this many layers and a drawing on each, and Ann and Ben who have opened it. */
async function annAndBen(count: number) {
	const all = new BoardPeople(1, { message: 50, upload: 50 });
	const names = Array.from({ length: count }, (_, index) => `layer-${index}`);
	all.board = {
		boardId: BOARD, version: 1, viewport: { x: 0, y: 0, zoom: 1 }, activeLayerId: names.at(-1),
		layers: names.map((id, order) => ({ id, name: id, order })), elements: names.map((id) => rect(`on-${id}`, id))
	};
	const ann = await all.person('ann'), ben = await all.person('ben');
	for (const one of [ann, ben]) one.open();
	await all.pass();
	return { all, ann, ben, names };
}
const layersOf = ({ layers }: Any): string[] => layers.map(({ id }: Any) => id).sort();
const lies = ({ elements }: Any) => Object.fromEntries(elements.map(({ id, layerId }: Any) => [id, layerId]));
const add = (person: Person, name: string) => person.app.boardStore.addLayer({ id: name, name });

describe('a board with many layers', () => {
	test('keeps every one, with what is on it, when somebody opens it and saves', async () => {
		const { all, ann, ben, names } = await annAndBen(MAX_WHITEBOARD_LAYERS + 8);
		ann.app.boardStore.updateElement('on-layer-0', { x: 50 });
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) {
			expect(layersOf(board)).toEqual([...names].sort());
			expect(lies(board)).toEqual(Object.fromEntries(names.map((id) => [`on-${id}`, id])));
		}
		expect(all.board.version).toBe(2);
	});

	test('keeps both when two people add the last one at the same moment', async () => {
		const { all, ann, ben } = await annAndBen(MAX_WHITEBOARD_LAYERS - 1);
		for (const [person, name] of [[ann, 'hers'], [ben, 'theirs']] as const) {
			add(person, name);
			person.app.boardStore.addElement(rect(`on-${name}`, name));
		}
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) {
			expect(layersOf(board)).toHaveLength(MAX_WHITEBOARD_LAYERS + 1);
			expect(lies(board)).toMatchObject({ 'on-hers': 'hers', 'on-theirs': 'theirs' });
		}
	});

	test('is not drawn anew as a whole each time somebody looks elsewhere', () => {
		// Each layer is drawn on a canvas of its own, which is cleared first.
		let drawn = 0;
		const context: Any = new Proxy({}, { get: (_, name) => () => { if (name === 'clearRect') drawn += 1; }, set: () => true });
		const page = globalThis as Any, before = page.document;
		page.document = { createElement: () => ({ width: 0, height: 0, getContext: () => context }) };
		try {
			const layers: Any[] = Array.from({ length: 12 }, (_, order) => ({ id: `drawn-${order}`, order, createdAt: 0, name: '', visible: true, opacity: 1 }));
			const elements = layers.map(({ id }) => ({ ...rect(`on-${id}`, id), opacity: 1 })) as Any[];
			const looks = (shown = layers) => {
				drawn = 0;
				renderLayersWithBlend(context, elements, { x: 0, y: 0, zoom: 1 }, shown, 800, 600, 1);
				return drawn;
			};
			// Eight of them are kept.
			expect([looks(), looks(), looks(), looks()]).toEqual([12, 4, 4, 4]);
			// Those that are hidden make room for the ones on screen.
			const top = layers.map((layer, n) => ({ ...layer, visible: n > 5 }));
			expect([looks(top), looks(top), looks(top), looks(top)].slice(2)).toEqual([0, 0]);
		} finally {
			page.document = before;
		}
	});
});
