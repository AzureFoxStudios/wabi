import { describe, expect, test } from 'bun:test';
import { BOARD, BoardPeople, stored, type Person } from './boardPeople.fixture';

// Undo takes back what this person did, the last thing first, whether drawn, painted or done to a layer, and nothing
// that somebody else did.

type Any = any;
const rect = (id: string, layerId = 'layer-0', more = {}) =>
	({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, zIndex: 1, opacity: 1, strokeColor: '#111111', layerId, updatedAt: 1, ...more });

async function annAndBen(layers = 1, seed = 1, lines = { message: 20, upload: 50 }) {
	const all = new BoardPeople(seed, lines);
	const names = Array.from({ length: layers }, (_, index) => `layer-${index}`);
	all.board = {
		boardId: BOARD, version: 1, viewport: { x: 0, y: 0, zoom: 1 }, activeLayerId: 'layer-0',
		layers: names.map((id, order) => ({ id, name: id, order, opacity: 1 })), elements: names.map((id) => rect(`on-${id}`, id))
	};
	const ann = await all.person('ann'), ben = await all.person('ben');
	for (const one of [ann, ben]) one.open();
	await all.pass();
	const board = ({ app }: Person) => app.boardStore;
	return { all, ann, ben, hers: board(ann), theirs: board(ben) };
}
const state = ({ app }: Person) => { let now: Any; app.boardStore.subscribe((is: Any) => { now = is; })(); return now; };
const layersOf = ({ layers }: Any): string[] => layers.map(({ id }: Any) => id).sort();
const lies = ({ elements }: Any) => Object.fromEntries(elements.map(({ id, layerId }: Any) => [id, layerId]));
const everywhere = async (all: BoardPeople, check: (board: Any) => void) => {
	await all.pass();
	for (const board of [all.board, ...all.people.map((person) => person.board())]) check(board);
};
/** Everything a board shows, without when. */
const shown = ({ elements, layers, canvasBgColor }: Any) => {
	const plain = (list: Any[]) => JSON.parse(JSON.stringify(list.map(({ updatedAt: _, createdAt: __, ...one }) => one))).sort((a: Any, b: Any) => a.id < b.id ? -1 : 1);
	return { elements: plain(elements), layers: plain(layers), canvasBgColor: canvasBgColor ?? '#e6e6e6' };
};

describe('a step back', () => {
	test('of only what was done since a moment leaves what is older, also when nothing was done since, or only an empty step', async () => {
		const { all, ann, ben, hers, theirs } = await annAndBen();
		hers.addElement(rect('hers'));
		await all.pass();
		const ids = () => Object.keys(lies(ann.board())).sort(), then = state(ann).undoStack;
		hers.undoSince(then);
		hers.pushHistoryCheckpoint();
		// Somebody else's save in between is no step of hers.
		theirs.addElement(rect('theirs'));
		await all.pass();
		hers.undoSince(then);
		expect(ids()).toEqual(['hers', 'on-layer-0', 'theirs']);
		hers.addElement(rect('just now'));
		hers.undoSince(then);
		expect(ids()).toEqual(['hers', 'on-layer-0', 'theirs']);
		hers.undo();
		await everywhere(all, (board) => expect(Object.keys(lies(board)).sort()).toEqual(['on-layer-0', 'theirs']));
	});

	test('leaves a paint layer that was added since, with what others painted on it', async () => {
		const { all, ann, ben, hers } = await annAndBen();
		hers.addElement(rect('hers'));
		hers.addRasterLayer('Paint');
		await all.pass();
		await ben.stroke(100, 100, '#00ff00');
		await all.pass();
		const { id } = ben.paintLayer(), painted = stored(all, ben.paintLayer());
		expect(painted.size).toBeGreaterThan(0);
		hers.undo();
		await everywhere(all, (board) => {
			expect(Object.keys(lies(board))).toEqual(['on-layer-0']);
			expect(layersOf(board)).toEqual(['layer-0', id].sort());
		});
		expect(stored(all, ann.paintLayer())).toEqual(painted);
		expect(ann.screen()).toEqual(painted);
		expect(ann.place().layer).toBe(id);
	});

	test('takes a layer nobody else used, and she draws on the one before', async () => {
		const { all, ann, hers } = await annAndBen();
		const { id } = hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		await all.pass();
		hers.undo(); hers.undo();
		await everywhere(all, (board) => expect(layersOf(board)).toEqual(['layer-0']));
		expect(ann.place().layer).toBe('layer-0');
		hers.redo();
		expect(ann.place().layer).toBe(id);
		expect(ann.screen(id).size).toBe(0);
		hers.redo();
		await everywhere(all, (board) => expect(layersOf(board)).toEqual(['layer-0', id].sort()));
		expect(stored(all, all.board.layers.find((one: Any) => one.id === id)).size).toBeGreaterThan(0);
	});

	test('leaves a layer somebody else drew on', async () => {
		const { all, hers, theirs } = await annAndBen();
		hers.addLayer({ id: 'new', name: 'new' });
		await all.pass();
		theirs.addElement(rect('theirs', 'new'));
		await all.pass();
		hers.undo();
		await everywhere(all, (board) => expect(lies(board)).toEqual({ 'on-layer-0': 'layer-0', theirs: 'new' }));
	});

	test('takes paint and shapes in the order they came, whatever layer is chosen and locked', async () => {
		const { all, ann, hers } = await annAndBen();
		const { id } = hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		hers.addElement(rect('shape', id));
		await ann.stroke(200, 200, '#00ff00');
		hers.updateLayer(id, { lockAlpha: true });
		hers.setActiveLayerId('layer-0');
		await all.pass();
		const there = (run: () => void) => { run(); return [ann.screen(id).size, 'shape' in lies(ann.board())]; };
		const [both] = there(() => {}), one = Number(both) / 2;
		const seen = [hers.undo, hers.undo, hers.undo, hers.undo, hers.redo, hers.redo, hers.redo, hers.redo].map(there);
		expect(seen).toEqual([[both, true], [one, true], [one, false], [0, false], [one, false], [one, true], [both, true], [both, true]]);
		await everywhere(all, (board) => expect('shape' in lies(board)).toBe(true));
	});

	test('waits while the pen is down on that layer', async () => {
		const { all, ann, hers } = await annAndBen();
		hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		const stroke = ann.stroke(200, 200, '#00ff00', { ms: 100 });
		hers.undo();
		expect(state(ann).redoStack).toEqual([]);
		await stroke;
		await all.pass();
		expect(ann.screen().size).toBe(48);
	});

	test('brings a layer back with everything on it, and redo takes it again', async () => {
		const { all, ann, ben, hers } = await annAndBen(2);
		const { id } = hers.addRasterLayer('Paint');
		await all.pass();
		await ben.stroke(100, 100, '#00ff00');
		await all.pass();
		const painted = stored(all, ben.paintLayer());
		hers.deleteLayer(id);
		hers.deleteLayer('layer-1');
		await everywhere(all, (board) => expect(lies(board)).toEqual({ 'on-layer-0': 'layer-0' }));
		hers.undo(); hers.undo();
		await everywhere(all, (board) => {
			expect(layersOf(board)).toEqual(['layer-0', 'layer-1', id].sort());
			expect(lies(board)['on-layer-1']).toBe('layer-1');
			expect(stored(all, board.layers.find((one: Any) => one.id === id))).toEqual(painted);
		});
		expect(ann.place().layer).toBe(id);
		hers.redo(); hers.redo();
		await everywhere(all, (board) => expect(layersOf(board)).toEqual(['layer-0']));
	});

	test('is lost once she does something else', async () => {
		const { all, ann, hers } = await annAndBen();
		hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		hers.undo();
		hers.addElement(rect('hers'));
		hers.undo();
		hers.addElement(rect('later'));
		hers.redo();
		await everywhere(all, (board) => expect(Object.keys(lies(board)).sort()).toEqual(['later', 'on-layer-0']));
		expect(ann.screen().size).toBe(0);
	});

	test('takes a drag, a paste, a sweep and a slider as one, and passes over what is no longer hers', async () => {
		const { all, ann, hers, theirs } = await annAndBen();
		const at = () => ann.board().elements.map(({ id, x }: Any) => `${id} ${x}`).join();
		hers.pushHistoryCheckpoint();
		for (const x of [1, 2, 3]) hers.updateElementsBatch([{ id: 'on-layer-0', partial: { x } }], { recordHistory: false });
		hers.asOneStep(() => { hers.addLayer({ id: 'pasted', name: 'pasted', locked: true }); hers.placeImport(rect('picture', 'pasted')); });
		hers.pushHistoryCheckpoint();
		for (const opacity of [0.9, 0.5, 0.2]) { hers.setLayerOpacity('layer-0', opacity); await all.pass(100); }
		hers.setCanvasBgColor('#ff0000');
		hers.updateLayer('pasted', { locked: false });
		hers.pushHistoryCheckpoint();
		for (const id of ['picture', 'on-layer-0']) hers.deleteElements([id], { recordHistory: false });
		expect(at()).toBe('');
		hers.undo();
		expect(at().split(',').sort()).toEqual(['on-layer-0 3', 'picture 0']);
		await all.pass();
		hers.undo();
		expect([ann.board().canvasBgColor, ann.board().layers.find(({ id }: Any) => id === 'pasted').locked]).toEqual(['#ff0000', true]);
		hers.undo();
		expect([ann.board().canvasBgColor, ann.board().layers.find(({ id }: Any) => id === 'layer-0').opacity]).toEqual(['#e6e6e6', 0.2]);
		hers.undo();
		expect(ann.board().layers.find(({ id }: Any) => id === 'layer-0').opacity).toBe(1);
		hers.undo();
		expect([at(), layersOf(ann.board())]).toEqual(['on-layer-0 3', ['layer-0']]);
		await all.pass();
		theirs.updateElement('on-layer-0', { x: 50 });
		await all.pass();
		hers.undo();
		await everywhere(all, (board) => expect(board.elements[0].x).toBe(50));
	});

	test('keeps what somebody else changed in the middle of a drag', async () => {
		const { all, hers, theirs } = await annAndBen();
		hers.pushHistoryCheckpoint();
		hers.updateElement('on-layer-0', { x: 5 }, { recordHistory: false });
		await all.pass(200);
		theirs.updateElement('on-layer-0', { strokeColor: '#00ff00' });
		await all.pass(200);
		hers.updateElement('on-layer-0', { x: 9 }, { recordHistory: false });
		await all.pass();
		hers.undo();
		await everywhere(all, (board) => expect(board.elements[0]).toMatchObject({ x: 0, strokeColor: '#00ff00' }));
	});

	test('is still there after a look elsewhere, but not on a page that was loaded anew', async () => {
		const { all, ann, hers } = await annAndBen();
		hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		hers.addElement(rect('hers'));
		await all.pass();
		ann.leave();
		await all.pass();
		ann.open();
		await all.pass();
		hers.undo();
		await everywhere(all, (board) => expect(Object.keys(lies(board))).toEqual(['on-layer-0']));
		hers.undo();
		expect(ann.screen().size).toBe(0);
		await all.pass();
		await ann.reload();
		await all.pass();
		expect(state(ann).undoStack).toEqual([]);
	});
});

describe('a step back that crosses with something else', () => {
	const mine = 'on-layer-1';
	const find = (board: Any) => board.elements.find(({ id }: Any) => id === mine);
	const [erase, move, add, colour] = [
		[(one: Any) => one.deleteElements([mine]), (board: Any) => !!find(board)],
		[(one: Any) => one.updateElement(mine, { x: 100 }), (board: Any) => find(board)?.x === 0],
		[(one: Any) => one.addElement(rect('hers')), (board: Any) => !('hers' in lies(board))],
		[(one: Any) => one.setCanvasBgColor('#ff0000'), (board: Any) => (board.canvasBgColor ?? '#e6e6e6') === '#e6e6e6']
	] as Array<[(one: Any) => void, (board: Any) => boolean]>;
	const layer: [(one: Any) => void, (board: Any) => boolean] = [(one) => one.deleteLayer('layer-1'), (board) => layersOf(board).includes('layer-1') && find(board)?.layerId === 'layer-1'];

	test('counts, although somebody else has just saved the board as it was before it', async () => {
		const wrong: string[] = [];
		for (const [name, [act, back]] of Object.entries({ erase, move, add, colour, layer })) for (let seed = 1; seed <= 40; seed++) {
			const { all, hers, theirs } = await annAndBen(2, seed, { message: 300, upload: 50 });
			theirs.addElement(rect('theirs'));
			await all.pass(1000 + all.chance() * 1000);
			act(hers);
			await all.pass(all.chance() * 1200);
			hers.undo();
			await all.pass();
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (!back(board) || !lies(board).theirs) { wrong.push(`${name} ${seed}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	test('counts, although her own save went out before it and the connection broke', async () => {
		const wrong: string[] = [];
		for (const [name, [act, back]] of Object.entries({ erase, move, add, colour, layer })) for (let seed = 1; seed <= 40; seed++) {
			const { all, ann, hers } = await annAndBen(2, seed, { message: 600, upload: 50 });
			act(hers);
			await all.pass(1990 + all.chance() * 500);
			hers.undo();
			await all.pass(all.chance() * 300);
			ann.disconnect();
			await all.pass(5000);
			await ann.connect();
			await all.pass();
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (!back(board)) { wrong.push(`${name} ${seed}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	// What one of them does and the other as well, and how the board is when only the other's counts.
	const same: Array<[string, (one: Any) => void, (one: Any) => void, (board: Any) => boolean]> = [
		['erase', (one) => one.deleteElements([mine]), (one) => one.deleteElements([mine]), (board) => !find(board)],
		['move', (one) => one.updateElement(mine, { x: 100 }), (one) => one.updateElement(mine, { x: 50 }), (board) => find(board)?.x === 50 && board.elements.length === 2],
		['layer', (one) => one.setLayerOpacity('layer-1', 0.5), (one) => one.setLayerOpacity('layer-1', 0.8), (board) => board.layers.find(({ id }: Any) => id === 'layer-1').opacity === 0.8],
		['no layer', (one) => one.deleteLayer('layer-1'), (one) => one.deleteLayer('layer-1'), (board) => !layersOf(board).includes('layer-1')],
		['colour', (one) => one.setCanvasBgColor('#ff0000'), (one) => one.setCanvasBgColor('#0000ff'), (board) => board.canvasBgColor === '#0000ff']
	];

	test('leaves what others did with the same thing, when nobody saw what she did', async () => {
		const wrong: string[] = [];
		for (const [name, hersDoes, theirsDoes, right] of same) for (let seed = 1; seed <= 10; seed++) {
			const { all, ann, hers, theirs } = await annAndBen(2, seed);
			ann.disconnect();
			await all.pass(4000);
			hersDoes(hers);
			await all.pass(100);
			hers.undo();
			theirsDoes(theirs);
			await all.pass(4000);
			await ann.connect();
			await all.pass();
			if (ann.said.some((one: Any) => typeof one === 'number')) wrong.push(`${name} ${seed} twice`);
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (!right(board)) { wrong.push(`${name} ${seed}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	test('counts for a long drag as well, of which others saved a place on the way', async () => {
		const wrong: string[] = [];
		for (let seed = 1; seed <= 60; seed++) {
			const { all, hers, theirs } = await annAndBen(2, seed, { message: 300, upload: 50 });
			theirs.addElement(rect('theirs'));
			await all.pass(1400 + all.chance() * 700);
			for (let x = 10; x <= 100; x += 10) { hers.updateElement(mine, { x }, { recordHistory: x === 10 }); await all.pass(50); }
			hers.undo();
			await all.pass();
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (find(board)?.x !== 0 || !lies(board).theirs) { wrong.push(`${seed}: ${find(board)?.x}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	test('says nothing about what only somebody else changed on the same thing', async () => {
		const { all, ann, hers, theirs } = await annAndBen(2);
		hers.updateElement(mine, { x: 100 });
		await all.pass(100);
		hers.undo();
		await all.pass(200);
		theirs.updateElement(mine, { strokeColor: '#0000ff' });
		await all.pass(200);
		expect(find(ann.board()).strokeColor).toBe('#0000ff');
		ann.disconnect();
		await all.pass(4000);
		theirs.undo();
		await all.pass(4000);
		await ann.connect();
		await everywhere(all, (board) => expect([find(board).x, find(board).strokeColor]).toEqual([0, '#111111']));
	});

	test('leaves the colour somebody else chose before hers was saved', async () => {
		const wrong: number[] = [];
		for (let seed = 1; seed <= 40; seed++) {
			const { all, hers, theirs } = await annAndBen(1, seed, { message: 600, upload: 50 });
			theirs.setCanvasBgColor('#0000ff');
			await all.pass(all.chance() * 1000);
			hers.setCanvasBgColor('#ff0000');
			await all.pass(all.chance() * 900);
			hers.undo();
			await all.pass();
			if (![all.board, ...all.people.map((person) => person.board())].every((board) => board.canvasBgColor === '#0000ff')) wrong.push(seed);
		}
		expect(wrong).toEqual([]);
	});

	test('counts, although it was lost with the connection, others save just then, and the connection breaks once more', async () => {
		const wrong: string[] = [];
		for (const again of [false, true]) for (const [name, [act, back]] of Object.entries({ erase, move, add, layer })) for (let seed = 1; seed <= 40; seed++) {
			const { all, ann, hers, theirs } = await annAndBen(2, seed, { message: 400, upload: 50 });
			act(hers);
			await all.pass(1000);
			ann.disconnect();
			hers.undo();
			await all.pass(4000);
			if (!again) theirs.addElement(rect('theirs'));
			await all.pass(all.chance() * 2500);
			await ann.connect();
			if (again) {
				await all.pass(all.chance() * 1500);
				ann.disconnect();
				await all.pass(4000);
				await ann.connect();
			}
			await all.pass();
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (!back(board) || (!again && !lies(board).theirs)) { wrong.push(`${name} ${seed}${again ? ' again' : ''}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	test('counts with three people, whoever of the others saves meanwhile', async () => {
		const wrong: string[] = [];
		for (const [name, [act, back]] of Object.entries({ erase, move, add, layer })) for (let seed = 1; seed <= 40; seed++) {
			const { all, hers, theirs } = await annAndBen(2, seed, { message: 700, upload: 50 });
			const cara = await all.person('cara');
			cara.open();
			await all.pass();
			theirs.addElement(rect('theirs'));
			await all.pass(all.chance() * 1500);
			cara.app.boardStore.addElement(rect('caras'));
			await all.pass(all.chance() * 1000);
			act(hers);
			await all.pass(all.chance() * 800);
			hers.undo();
			await all.pass();
			for (const board of [all.board, ...all.people.map((person) => person.board())]) if (!back(board) || !lies(board).theirs || !lies(board).caras) { wrong.push(`${name} ${seed}`); break; }
		}
		expect(wrong).toEqual([]);
	});

	test('shows of a paint layer that comes back what is stored of it, whatever was under way when it went', async () => {
		for (const wait of [0, 10, 200, 2500]) {
			const { all, ann, ben, hers } = await annAndBen(1, 1 + wait, { message: 20, upload: 400 });
			const { id } = hers.addRasterLayer('Paint'), same = async (points: number) => {
				await all.pass();
				const picture = stored(all, all.board.layers.find((one: Any) => one.id === id));
				expect([picture.size > 0, ann.screen(id), ben.screen(id)]).toEqual([points > 0, picture, picture]);
			};
			await ann.stroke(100, 100, '#ff0000');
			await all.pass();
			hers.undo(); hers.undo();
			await all.pass(wait);
			hers.redo();
			await same(0);
			hers.redo();
			await same(1);
			// Gone and back before the stroke is stored.
			await ann.stroke(200, 200, '#0000ff');
			await all.pass(wait / 10);
			hers.deleteLayer(id);
			await all.pass(wait);
			hers.undo();
			await same(1);
			expect(ann.screen(id).size).toBe(48);
			await ben.stroke(300, 300, '#00ff00');
			await all.pass(30);
			hers.deleteLayer(id);
			await all.pass(wait);
			hers.undo();
			await same(1);
			expect(ben.screen(id).size).toBe(72);
		}
	});

	test('waits while she paints, also when the layer itself would go', async () => {
		const { all, ann, hers } = await annAndBen();
		const { id } = hers.addRasterLayer('Paint');
		await all.pass();
		const stroke = ann.stroke(100, 100, '#ff0000', { ms: 100 });
		hers.undo();
		await stroke;
		await everywhere(all, (board) => expect(layersOf(board)).toContain(id));
		expect(ann.screen(id).size).toBe(24);
		hers.undo(); hers.undo();
		await everywhere(all, (board) => expect(layersOf(board)).toEqual(['layer-0']));
		hers.redo(); hers.redo();
		await all.pass();
		expect(ann.screen(id).size).toBe(24);
	});
});

test('no colour of its own can be taken back after a save, and a slider on a new paint layer is one step', async () => {
	const { all, ann, hers, theirs } = await annAndBen();
	hers.setCanvasBgColor('#ff0000');
	await all.pass();
	hers.setCanvasBgColor(undefined);
	await all.pass();
	theirs.addElement(rect('theirs'));
	await all.pass();
	hers.undo();
	await everywhere(all, (board) => expect(board.canvasBgColor).toBe('#ff0000'));
	const { id } = hers.addRasterLayer('Paint'), steps = state(ann).undoStack.length;
	for (const opacity of [0.9, 0.5, 0.2]) { hers.setLayerOpacity(id, opacity); await all.pass(100); }
	expect(state(ann).undoStack.length).toBe(steps + 1);
});

/** What is in one of them and not like that in the other. */
const apart = (a: Any, b: Any): string[] => (['elements', 'layers'] as const).flatMap((list) => [[a, b, 'is'], [b, a, 'wanted']].flatMap(([one, other, word]) =>
	one[list].map((thing: Any) => JSON.stringify(thing, Object.keys(thing).sort())).filter((thing: string) => !other[list].some((two: Any) => JSON.stringify(two, Object.keys(two).sort()) === thing)).map((thing: string) => `${word} ${thing}`)))
	.concat(a.canvasBgColor === b.canvasBgColor ? [] : [`is ${a.canvasBgColor}, wanted ${b.canvasBgColor}`]);

type Act = [string, ...Any[]];
/** Ann and Ben do all kinds of things. The answer is what Ben did that had an effect, and the board at the end. */
async function together(seed: number) {
	const { all, ann, ben, hers, theirs } = await annAndBen(3, seed);
	const { chance, one } = all, done: Act[] = [];
	let n = 0;
	const change = (who: string) => one<() => Any>([() => ({ x: ++n, y: -n }), () => ({ x: ++n }), () => ({ strokeColor: `#${String(100_000 + ++n)}` }), () => ({ opacity: ++n / 1000 }), () => ({ zIndex: ++n }), ...(who === 'ann' ? [() => ({ width: ++n })] : [])])();
	const base = () => one(['layer-0', 'layer-1', 'layer-2']);
	for (let step = 0; step < 40; step++) {
		await all.pass(300 + chance() ** 3 * 5000);
		if (chance() < 0.4) {
			const before = shown(ben.board()), ids = before.elements.map(({ id }: Any) => id).filter((id: string) => /^(on|ben)-/.test(id)), layer = base();
			const act = one<() => Act>([
				() => ['addElement', rect(`ben-${++n}`, layer)], () => ['updateElement', one(ids), change('ben')], () => ['updateElement', one(ids), change('ben')],
				() => ['updateLayer', layer, one([{ name: `ben ${++n}` }, { opacity: ++n / 1000 }])],
				() => ['deleteElements', [one(ids)]]
			])();
			// Nothing on or with what is Ann's: without her it would not be there.
			if (JSON.stringify(act).includes('ann') || !layersOf(ben.board()).includes(layer)) continue;
			theirs[act[0]](...act.slice(1));
			if (!Bun.deepEquals(before, shown(ben.board()))) done.push(act);
			continue;
		}
		const ids = ann.board().elements.map(({ id }: Any) => id), layer = one(ann.board().layers as Any[]).id;
		one<() => void>([
			() => hers.addElement(rect(`ann-${++n}`, layer)), () => hers.updateElement(one(ids), change('ann')), () => hers.updateElement(one(ids), change('ann')),
			() => hers.updateElementsBatch([one(ids), one(ids)].map((id) => ({ id, partial: change('ann') }))), () => hers.deleteElements([one(ids), one(ids)]),
			() => hers.addLayer({ id: `ann-layer-${++n}`, name: 'ann' }), () => hers.updateLayer(layer, one([{ name: `ann ${++n}` }, { opacity: ++n / 1000 }, { visible: chance() < 0.5 }])),
			() => hers.deleteLayer(layer), () => hers.moveLayerToIndex(layer, Math.floor(chance() * 4)), () => hers.duplicateElements([one(ids)]),
			() => hers.setCanvasBgColor(`#${String(100_000 + ++n)}`), () => hers.undo(), () => hers.redo()
		])();
	}
	await all.pass();
	return { all, ann, ben, done };
}

test('whatever she did: taken back, the board is as if she had never been there, and done again it is as it was', async () => {
	const wrong: string[] = [];
	for (let seed = 1; seed <= 250; seed++) {
		const { all, ann, done } = await together(seed);
		const report = (what: string, is: Any, wanted: Any) => { const found = apart(is, wanted); if (found.length) wrong.push(`${seed} ${what}: ${found.join('\n')}`); };
		const takeAll = async (way: 'undo' | 'redo') => {
			for (let left = 100; state(ann)[`${way}Stack`].length && left; left--) ann.app.boardStore[way]();
			await all.pass();
			const [now, ...others] = [all.board, ...all.people.map((person) => person.board())].map(shown);
			for (const one of others) report(way, one, now);
			return now;
		};
		// What she had taken back before is done again first, so that everything is.
		await takeAll('redo');
		const everything = shown(all.board), without = await takeAll('undo'), again = await takeAll('redo');
		const alone = await annAndBen(3);
		for (const [name, ...args] of done) { alone.theirs[name](...args); await alone.all.pass(300); }
		await alone.all.pass();
		report('undo', without, shown(alone.all.board));
		report('redo', again, everything);
	}
	expect([wrong.length, wrong[0]]).toEqual([0, undefined as never]);
}, 60_000);
