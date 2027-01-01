import { expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Lines, type Person } from './boardPeople.fixture';

// On slow lines saves, the answers to them, the board the app asks for and what is drawn meanwhile cross in every
// order. Everybody changes only what is their own: at the end the server has each thing as its owner left it.

type Any = any;

const empty = () => ({ boardId: BOARD, version: 3, layers: [{ id: 'layer-default', name: 'Main', order: 0, createdAt: 1 }], elements: [] });

async function play(seed: number, names: string[], lines: Lines, steps: number, breaks: boolean): Promise<string[]> {
	const all = new BoardPeople(seed, lines), things = new Map<string, { x: number; layer: string; owner: Person }>(), people: Person[] = [];
	all.board = empty();
	for (const name of names) people.push(await all.person(name));
	for (const person of people) person.open();
	await all.pass();
	for (let step = 0; step < steps; step++) {
		await all.pass(all.chance() ** 2 * 12_000);
		const person = all.one(people), what = all.chance(), { boardStore } = person.app;
		if (what < 0.88 && !person.onBoard) continue;
		const own: string[] = person.board().elements.map(({ id }: Any) => id).filter((id: string) => things.get(id)?.owner === person);
		if (what < 0.35) {
			const id = `${person.name} ${step}`;
			// On any layer they see, also one that somebody else has just made and not saved.
			if (!lines.old && what < 0.05) boardStore.addLayer({ id: `layer of ${id}`, name: id });
			const layer = all.one(person.board().layers as Any[]).id;
			things.set(id, { x: 0, layer, owner: person });
			boardStore.addElement({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, zIndex: 0, layerId: layer });
		} else if (what < 0.65) {
			if (!own.length) continue;
			const id = all.one(own), x = all.one([0, 5, 9]);
			things.get(id)!.x = x;
			boardStore.updateElement(id, { x });
		} else if (what < 0.88) {
			if (!own.length) continue;
			const id = all.one(own);
			things.delete(id);
			boardStore.deleteElements([id]);
		} else if (!breaks) continue;
		else if (what < 0.91) person.disconnect();
		else if (what < 0.95) await person.connect();
		else if (what < 0.97) person.leave();
		else person.open();
	}
	await all.pass(5000);
	for (const person of people) { await person.connect(); person.open(); }
	await all.pass();
	const there = (elements: Any[]) => elements.map(({ id, x, layerId }) => `${id} at ${x} on ${layerId}`).sort().join(', ');
	const wanted = there([...things].map(([id, { x, layer }]) => ({ id, x, layerId: layer }))), found: string[] = [];
	if (there(all.board.elements) !== wanted) found.push(`the server: ${there(all.board.elements)}, wanted ${wanted}`);
	for (const person of people) {
		if (there(person.board().elements) !== wanted) found.push(`${person.name}: ${there(person.board().elements)}, wanted ${wanted}`);
		if (person.app.boardStore.hasUnsaved(BOARD)) found.push(`${person.name} has something unsaved`);
	}
	return found;
}

test.each([
	['one person, messages take up to half a minute', ['ann'], { message: 30_000, upload: 0 }, 20, false, 500],
	['one person, some saves are refused or dropped', ['ann'], { message: 8000, upload: 0, refused: 0.1, dropped: 0.1 }, 30, false, 300],
	['one person, whose connection breaks and who leaves', ['ann'], { message: 3000, upload: 0 }, 40, true, 300],
	['two people', ['ann', 'ben'], { message: 300, upload: 0 }, 30, false, 150],
	['three people, slow lines', ['ann', 'ben', 'carl'], { message: 8000, upload: 0 }, 30, false, 100],
	['two people, one with an old page', ['ann', 'old ben'], { message: 300, upload: 0 }, 30, false, 150],
	['an older server, one person, messages take up to half a minute', ['ann'], { message: 30_000, upload: 0, old: true }, 20, false, 500],
	['an older server, one person, some saves are refused or dropped', ['ann'], { message: 8000, upload: 0, refused: 0.1, dropped: 0.1, old: true }, 30, false, 300],
	['an older server, one person, whose connection breaks and who leaves', ['ann'], { message: 3000, upload: 0, old: true }, 40, true, 300],
	['an older server, two people', ['ann', 'ben'], { message: 300, upload: 0, old: true }, 30, false, 150]
] as Array<[string, string[], Lines, number, boolean, number]>)('nothing is lost, and nothing erased comes back: %s', async (_, names, lines, steps, breaks, seeds) => {
	const found: Array<[number, string[]]> = [];
	for (let seed = 1; seed <= seeds; seed++) {
		const faults = await play(seed, names, lines, steps, breaks);
		if (faults.length) found.push([seed, faults]);
	}
	expect(found).toEqual([]);
}, 30_000);

const three = async (seed = 1) => {
	const all = new BoardPeople(seed, { message: 50, upload: 50 });
	all.board = empty();
	const [ann, ben, carl] = [await all.person('ann'), await all.person('ben'), await all.person('carl')];
	for (const one of [ann, ben, carl]) one.open();
	await all.pass();
	return { all, ann, ben, carl };
};
const rect = (id: string, more = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, zIndex: 0, layerId: 'layer-default', ...more });
const ids = (board: Any): string[] => board.elements.map(({ id }: Any) => id).sort();

test('what somebody draws on a layer that its maker has not saved yet stays on it, for everybody', async () => {
	const { all, ann, ben, carl } = await three();
	const sketch = ben.app.boardStore.addLayer({ name: 'Sketch' }).id;
	// Ben goes on drawing, so his own save waits.
	for (let nth = 0; nth < 8; nth++) {
		ben.app.boardStore.addElement(rect(`ben ${nth}`, { layerId: sketch }));
		if (nth === 1) ann.app.boardStore.addElement(rect('hers', { layerId: sketch }));
		await all.pass(1000);
	}
	expect(all.board.layers.map(({ id }: Any) => id)).toContain(sketch);
	for (const time of [0, 60_000]) {
		await all.pass(time);
		for (const board of [all.board, ann.board(), ben.board(), carl.board()]) expect(board.elements.find(({ id }: Any) => id === 'hers').layerId).toBe(sketch);
	}
	for (const board of [all.board, ann.board(), carl.board()]) expect(board.layers).toHaveLength(2);
});

test('whoever does not know of a new layer does not move what lies on it', async () => {
	const { all, ann, ben, carl } = await three();
	carl.app.boardStore.addElement(rect('his'));
	await all.pass(1000);
	all.loses = (to, event, { patch }) => to === ben.line && event === 'whiteboard:patch' && patch.op === 'layer:create';
	const sketch = ann.app.boardStore.addLayer({ name: 'Sketch' }).id;
	ann.app.boardStore.addElement(rect('hers', { layerId: sketch }));
	// Ben has something unsaved of his own when Carl's save comes.
	ben.app.boardStore.addElement(rect('mine'));
	await all.pass();
	ben.app.boardStore.updateElement('mine', { x: 5 });
	await all.pass();
	for (const board of [all.board, ann.board(), ben.board(), carl.board()]) {
		expect(ids(board)).toEqual(['hers', 'his', 'mine']);
		expect(board.elements.find(({ id }: Any) => id === 'hers').layerId).toBe(sketch);
	}
});

const sketched = (board: Any) => board.elements.filter(({ id }: Any) => id.startsWith('ben')).map(({ layerId }: Any) => layerId);
/** Ben draws on a layer he has just made, and goes on so that his save waits. Ann opens the board too late to hear of the layer. */
const lateForLayer = async () => {
	const { all, ann, ben, carl } = await three();
	ann.leave();
	await all.pass(100);
	const sketch = ben.app.boardStore.addLayer({ name: 'Sketch' }).id;
	await all.pass(1000);
	ann.open();
	await all.pass(500);
	return { all, ann, ben, carl, sketch };
};

test('whoever opens the board between a new layer and its save leaves what lies on it there', async () => {
	const { all, ann, ben, carl, sketch } = await lateForLayer();
	for (let nth = 0; nth < 14; nth++) {
		ben.app.boardStore.addElement(rect(`ben ${nth}`, { layerId: sketch }));
		await all.pass(1000);
		// Each of these is saved before Ben's layer is.
		if (nth === 0) { ann.app.boardStore.updateElement('ben 0', { x: 5 }); ann.app.flushSnapshotSave(BOARD); }
		if (nth === 1) { carl.app.boardStore.addElement(rect('his')); carl.app.flushSnapshotSave(BOARD); }
		if (nth === 2) { ann.app.boardStore.addElement(rect('hers')); ann.app.flushSnapshotSave(BOARD); }
	}
	await all.pass();
	ann.app.boardStore.updateElement('hers', { x: 5 });
	await all.pass();
	for (const board of [all.board, ann.board(), ben.board(), carl.board()]) {
		expect(sketched(board)).toEqual(Array(14).fill(sketch));
		expect([board.layers.length, board.elements.find(({ id }: Any) => id === 'ben 0').x]).toEqual([2, 5]);
	}
});

test('what is saved for somebody whose connection broke lies on their new layer when they are back', async () => {
	const { all, ann, ben, carl, sketch } = await lateForLayer();
	ben.app.boardStore.addElement(rect('ben 0', { layerId: sketch }));
	await all.pass(200);
	carl.app.boardStore.addElement(rect('his'));
	carl.app.flushSnapshotSave(BOARD);
	await all.pass(200);
	ben.disconnect();
	// Carl knows the layer and goes as well, so that Ann is the one who saves for Ben.
	carl.disconnect();
	ann.app.boardStore.addElement(rect('hers'));
	await all.pass(30_000);
	expect(sketched(all.board)).toEqual([sketch]);
	await carl.connect();
	await ben.connect();
	await all.pass();
	for (const board of [all.board, ann.board(), ben.board(), carl.board()]) expect([sketched(board), board.layers.length]).toEqual([[sketch], 2]);
});

test('what somebody paints on a layer that nobody has saved yet stays when their connection breaks for a moment', async () => {
	const { all, ann, ben } = await three();
	const { id } = ben.app.boardStore.addRasterLayer('Paint');
	await all.pass(300);
	expect(ann.paintLayer().id).toBe(id);
	// Ben goes before his save.
	ben.disconnect();
	await ann.stroke(20, 20, '#ff0000');
	ann.disconnect();
	await all.pass(4000);
	await ann.connect();
	await all.pass();
	expect(ann.screen(id).size).toBeGreaterThan(0);
	expect(all.board.layers.find((layer: Any) => layer.id === id)?.assetId).toBeTruthy();
});

test('what was drawn and erased again before it was saved does not come back from somebody who missed that', async () => {
	const { all, ann, ben, carl } = await three();
	carl.app.boardStore.addElement(rect('his'));
	await all.pass(1500);
	ben.app.boardStore.addElement(rect('gone'));
	await all.pass(200);
	expect(ids(ann.board())).toEqual(['gone', 'his']);
	all.loses = (to, event, { patch }) => to === ann.line && event === 'whiteboard:patch' && patch.op === 'delete';
	ben.app.boardStore.deleteElements(['gone']);
	await all.pass(20_000);
	ann.app.boardStore.addElement(rect('later'));
	await all.pass();
	for (const board of [all.board, ann.board(), ben.board(), carl.board()]) expect(ids(board)).toEqual(['his', 'later']);
});

test.each([['its owner heard of it', false], ['its owner missed it', true]])('what somebody erased of somebody else before it was saved stays away, and comes back when they take that back: %s', async (_, missed) => {
	for (const wait of [100, 500, 1000, 1500, 2000]) for (const back of [false, true]) {
		const { all, ann, ben, carl } = await three();
		ben.app.boardStore.addElement(rect('bens'));
		await all.pass(wait);
		all.loses = (to, event, { patch }) => missed && to === ben.line && event === 'whiteboard:patch' && patch.op === 'delete';
		ann.app.boardStore.deleteElements(['bens']);
		if (back) {
			await all.pass(wait);
			ann.app.boardStore.undo();
		}
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board(), carl.board()]) expect([wait, ids(board)]).toEqual([wait, back ? ['bens'] : []]);
		if (!back) ann.app.boardStore.undo();
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board(), carl.board()]) expect([wait, ids(board)]).toEqual([wait, ['bens']]);
	}
});

test('whoever only watches asks again when the board they asked for got lost too', async () => {
	const { all, ann, ben } = await three();
	const lost: string[] = [];
	all.loses = (to, event) => to === ann.line && !lost.includes(event) && ['whiteboard:saved', 'whiteboard:joined', 'whiteboard:patch'].includes(event) && !!(event === 'whiteboard:patch' || lost.push(event));
	for (const id of ['one', 'two', 'three']) {
		ben.app.boardStore.addElement(rect(id));
		await all.pass(30_000);
	}
	await all.pass();
	expect(lost).toEqual(['whiteboard:saved', 'whiteboard:joined']);
	expect(ids(ann.board())).toEqual(['one', 'three', 'two']);
});

test('what the server does not keep of a save is not sent once more', async () => {
	const { all, ann, ben } = await three();
	ann.app.boardStore.addElement(rect('picture', { type: 'image', src: 'elsewhere/one.png' }));
	await all.pass();
	expect(ann.sent.filter(({ event }) => event === 'whiteboard:save')).toHaveLength(1);
	expect(ann.app.boardStore.hasUnsaved(BOARD)).toBe(false);
	for (const board of [all.board, ann.board(), ben.board()]) expect([ids(board), board.elements[0].src]).toEqual([['picture'], undefined]);
});

test('a board without a colour gets none from a save about something else', async () => {
	const { all, ann, ben } = await three();
	ben.app.boardStore.addElement(rect('his'));
	await all.pass(1990);
	ann.app.boardStore.setCanvasBgColor('#ff0000');
	ann.app.flushSnapshotSave(BOARD);
	await all.pass();
	for (const board of [all.board, ann.board(), ben.board()]) expect(board.canvasBgColor).toBe('#ff0000');
});
