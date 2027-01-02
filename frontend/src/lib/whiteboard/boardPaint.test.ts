import { describe, expect, test } from 'bun:test';
import { BOARD, BoardPeople, stored, type Lines, type Person } from './boardPeople.fixture';

// A paint layer is one picture for everybody. Whatever order things happen in, no stroke may be lost, none
// that was taken back may come back, and nothing on the layer may move.

type Any = any;
/** `either`: one person erased it while something else that another one did with it was not saved, so that it depends on who was first. */
interface Drawn { x: number; y: number; colour: string; there: boolean; again?: boolean; erased?: Person; either?: boolean }

const colourOf = (n: number) => `#${(n * 40_503 % 0xfffffe + 1).toString(16).padStart(6, '0')}`;
/** The points of these strokes, as `Person.stroke` paints them. */
const points = (strokes: Drawn[]) => new Map(strokes.flatMap(({ x, y, colour }) => Array.from({ length: 24 }, (_, n): [number, number] =>
	[(y - 1 + n % 2) * 8192 + x - 1 + Math.floor(n / 2), 0xff000000 + parseInt(colour.slice(1), 16)])));

const whole = (screen: Map<number, number>, stroke: Drawn) => [...points([stroke])].every(([at, colour]) => screen.get(at) === colour);
/** Which strokes are whole at their place, and how many points lie elsewhere. */
function look(screen: Map<number, number>, strokes: Drawn[]) {
	const there = strokes.filter((stroke) => whole(screen, stroke)), more = screen.size - points(there).size;
	return `${there.map((stroke) => strokes.indexOf(stroke)).join(' ')}${more ? `, and ${more} points` : ''}`;
}

async function start(seed: number, names: string[], lines: Lines) {
	const all = new BoardPeople(seed, lines);
	all.board = { boardId: BOARD, version: 0, elements: [], layers: [
		{ id: 'layer-default', name: 'Main', order: 0, opacity: 1, mode: 'vector', createdAt: 1 }
	] };
	const people: Person[] = [];
	for (const name of names) people.push(await all.person(name));
	for (const person of people) person.open();
	await all.pass(20_000);
	people[0].app.boardStore.addRasterLayer('Paint');
	return { all, people };
}

/** Everybody is there again, nothing is on its way, and who was told that something is not saved has pressed Retry. */
async function settled(all: BoardPeople) {
	await all.pass(5000);
	for (const person of all.people) { await person.connect(); person.open(); }
	await all.pass();
	for (const { app } of all.people) void app.commitUnsentLayers(BOARD);
	await all.pass();
}

const savedPaint = (all: BoardPeople) => all.board.layers.find(({ mode }: Any) => mode === 'raster');

/** What is wrong at the end, or nothing. */
function wrong(all: BoardPeople, strokes: Drawn[]): string[] {
	const found: string[] = [], paint = savedPaint(all);
	if (!paint) return ['the server has no paint layer'];
	// Where it depended on who was first, everybody has what the server has.
	const server = stored(all, paint);
	const wanted = strokes.flatMap((stroke, n) => (stroke.either ? whole(server, stroke) : stroke.there) ? [n] : []).join(' ');
	const see = (who: string, layers: Any[], points: Map<number, number>) => {
		if (look(points, strokes) !== wanted) found.push(`${who}: ${look(points, strokes)}, wanted ${wanted}`);
		if (layers.map(({ id }) => id).join() !== `layer-default,${paint.id}`) found.push(`${who} has the layers ${layers.map(({ id }) => id)}`);
	};
	see('the server', all.board.layers, server);
	for (const person of all.people) {
		see(person.name, person.board().layers, person.screen());
		const { name, opacity } = person.board().layers[1];
		if (name !== paint.name || opacity !== paint.opacity) found.push(`${person.name} has ${name} ${opacity}, the server ${paint.name} ${paint.opacity}`);
		if (person.app.boardStore.hasUnsaved(BOARD) || person.app.hasUnstoredPaint(BOARD)) found.push(`${person.name} has something unsaved`);
		if (person.said.some((one) => typeof one === 'number')) found.push(`${person.name} was told of two versions`);
	}
	return found;
}

interface Taken { stroke: Drawn; erased: boolean }
/** What this person can take back, the last one at the end, and what they took back. */
const stepsOf = ({ app }: Person) => { let now: Any; app.boardStore.subscribe((state: Any) => { now = state; })(); return { undo: now.undoStack as object[], redo: now.redoStack as object[] }; };

async function play(seed: number, names: string[], lines: Lines, steps: number): Promise<string[]> {
	const { all, people } = await start(seed, names, lines), strokes: Drawn[] = [];
	/** Which stroke a step painted or erased. The others are about the layer. */
	const did = new Map<object, Taken>();
	// Until the server has the layer, it can be gone for a moment for everybody but who made it.
	const ready = (person: Person) => person.onBoard && !!person.paintLayer() && (person === people[0] || person.board().version > 0);
	await all.pass(all.chance() * 10_000);
	for (let step = 0; step < steps; step++) {
		await all.pass(all.chance() ** 2 * 6000);
		const person = all.one(people), what = all.chance();
		if (what < 0.5) {
			if (!ready(person)) continue;
			const n = strokes.length, stroke = { x: 20 + n % 40 * 30, y: 20 + Math.floor(n / 40) * 40 + n * 17 % 23 * 60, colour: colourOf(n), there: true };
			strokes.push(stroke);
			await person.stroke(stroke.x, stroke.y, stroke.colour, { ms: all.chance() < 0.3 ? all.chance() * 1500 : 0 });
			did.set(stepsOf(person).undo.at(-1)!, { stroke, erased: false });
		} else if (what < 0.68) {
			if (!ready(person)) continue;
			const back = what < 0.62, [from, to] = back ? ['undo', 'redo'] as const : ['redo', 'undo'] as const, before = stepsOf(person);
			if (!before[from].some((one) => did.has(one))) continue; // then only the layer itself would go
			person.app.boardStore[from]();
			const after = stepsOf(person), taken = after[to].length > before[to].length && did.get(after[to].at(-1)!);
			if (!taken) continue;
			const { stroke } = taken;
			stroke.there = back === taken.erased;
			stroke.again = true;
			stroke.either ||= !!stroke.erased && stroke.erased !== person;
		} else if (what < 0.76) person.disconnect();
		else if (what < 0.8) person.disconnect(true);
		else if (what < 0.88) await person.connect();
		else if (what < 0.92) person.leave();
		else if (what < 0.95) person.open();
		else if (what < 0.96) {
			if (!ready(person) || !person.line || person.app.boardStore.hasUnsaved(BOARD) || person.app.hasUnstoredPaint(BOARD)) continue;
			await person.reload();
		} else if (what < 0.985) {
			const screen = ready(person) ? person.screen() : new Map(), seen = strokes.filter((stroke) => whole(screen, stroke));
			if (!seen.length) continue;
			const stroke = all.one(seen);
			// What its painter did with it that is not in the saved board can be done once more on top of this.
			stroke.either ||= !stroke.there || !!stroke.again || !whole(stored(all, savedPaint(all)), stroke);
			Object.assign(stroke, { there: false, erased: person });
			await person.stroke(stroke.x, stroke.y, '#000000', { eraser: true });
			did.set(stepsOf(person).undo.at(-1)!, { stroke, erased: true });
		}
		else if (person.onBoard && person.board().layers[1]) {
			const { id } = person.board().layers[1];
			if (all.chance() < 0.5) person.app.boardStore.renameLayer(id, `Paint ${step}`);
			else person.app.boardStore.setLayerOpacity(id, all.chance());
		}
	}
	await settled(all);
	return wrong(all, strokes);
}

const at = (n: number, y: number): Drawn => ({ x: 50 + 30 * n, y, colour: colourOf(n), there: true });
const paint = (person: Person, { x, y, colour }: Drawn, more = {}) => person.stroke(x, y, colour, more);

describe('a paint layer two people paint on', () => {
	test('what is painted just before leaving the board is not lost, and nothing on the layer moves', async () => {
		const { all, people: [ann, ben] } = await start(1, ['ann', 'ben'], { message: 50, upload: 3000 });
		await all.pass();
		const strokes = [at(0, 300), at(1, 500), at(2, 60), at(3, 400)];
		await paint(ann, strokes[0]);
		await all.pass();
		await paint(ben, strokes[1]);
		await paint(ann, strokes[2]);
		ann.leave();
		await all.pass(200);
		await paint(ben, strokes[3]);
		await settled(all);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('when only the live connection breaks, both go on with the same layer', async () => {
		const { all, people: [ann, ben] } = await start(2, ['ann', 'ben'], { message: 50, upload: 500 });
		await all.pass();
		const strokes = [at(0, 300), at(1, 60), at(2, 500), at(3, 700)];
		await paint(ann, strokes[0]);
		await all.pass();
		ann.disconnect(true);
		await paint(ann, strokes[1]);
		await paint(ben, strokes[2]);
		await all.pass(5000);
		await ann.connect();
		await paint(ann, strokes[3]);
		await settled(all);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('a stroke that is saved can be taken back while somebody else paints', async () => {
		const { all, people: [ann, ben] } = await start(3, ['ann', 'ben'], { message: 50, upload: 1000 });
		await all.pass();
		const strokes = [at(0, 300), at(1, 60), at(2, 500)];
		await paint(ann, strokes[0]);
		await paint(ann, strokes[1]);
		await all.pass();
		ann.disconnect();
		ann.app.boardStore.undo();
		strokes[1].there = false;
		await paint(ben, strokes[2]);
		await settled(all);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('an older app stores only the area of its last stroke, and says nothing or something old of what it holds', async () => {
		for (const holds of [undefined, 'as it was']) {
			const { all, people: [ann, ben] } = await start(4, ['ann', 'ben'], { message: 50, upload: 1000 });
			await all.pass();
			const strokes = [at(0, 300), at(1, 60), at(2, 500), at(3, 700)], [first, , theirs] = strokes;
			await paint(ann, first);
			await all.pass();
			const layer = all.board.layers[1], left = theirs.x - 3, top = theirs.y - 3;
			all.pictures.set('older', { width: 20, height: 10, points: new Map([...points([theirs])].map(([at, colour]) => [at - top * 8192 - left, colour])) });
			const picture = { assetId: 'older', assetUrl: '/older', assetOffsetX: left, assetOffsetY: top, pixelWidth: 20, pixelHeight: 10 };
			void paint(ann, strokes[1]);
			ben.line!.emit('whiteboard:patch', { patch: { op: 'layer:update', id: layer.id, changes: picture } });
			ben.line!.emit('whiteboard:snapshot', { document: { ...all.board, layers: [all.board.layers[0], { ...layer, ...picture, holds: holds && layer.holds }] } });
			await all.pass();
			await paint(ann, strokes[3]);
			await settled(all);
			expect(wrong(all, strokes)).toEqual([]);
		}
	});

	test('more is painted without a connection than is kept stroke by stroke', async () => {
		const { all, people: [ann, ben] } = await start(5, ['ann', 'ben'], { message: 50, upload: 1000 });
		await all.pass();
		const strokes = Array.from({ length: 16 }, (_, n) => ({ ...at(n, 100 + 20 * n), there: n % 3 === 1 })), corner = { x: 1990, y: 900 };
		const other = at(20, 1500);
		for (const stroke of strokes) {
			// Over so much of the layer that some 10 MB are kept to take it back.
			await paint(ann, stroke, { also: corner });
			if (stroke === strokes[0]) {
				// Somebody else has the first one and saves it, which Ann does not hear of.
				await all.pass(1500);
				ann.disconnect();
				await paint(ben, other);
			}
			if (!stroke.there) ann.app.boardStore.undo();
		}
		await settled(all);
		expect(wrong(all, [...strokes, other, { ...strokes[13], ...corner }])).toEqual([]);
	});

	test('who paints on and on is seen by the others, although nothing is saved meanwhile', async () => {
		const { all, people: [ann, ben] } = await start(6, ['ann', 'ben'], { message: 50, upload: 100 });
		await all.pass();
		const strokes = Array.from({ length: 50 }, (_, n) => at(n, 100 + 20 * n));
		await paint(ann, strokes[0]);
		await all.pass();
		const { version } = all.board;
		for (const stroke of strokes.slice(1)) {
			await paint(ann, stroke);
			await all.pass(1000);
		}
		expect(all.board.version).toBe(version);
		expect(look(ben.screen(), strokes)).toBe(look(ann.screen(), strokes));
		await settled(all);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('however much is painted over a stroke while its painter is away, it stays under that', async () => {
		const { all, people: [ann, ben, cat] } = await start(9, ['ann', 'ben', 'cat'], { message: 50, upload: 100 });
		await all.pass();
		// Ann's is seen by the others and not saved yet. Ben paints over it, and then he and Cat go on and on.
		const covered = { ...at(0, 300), there: false }, over = { ...covered, colour: colourOf(1), there: true };
		const more = Array.from({ length: 90 }, (_, n) => at(n % 45 + 2, 400 + 12 * n));
		await paint(ann, covered);
		await all.pass(400);
		ann.disconnect();
		await all.pass(3000);
		await paint(ben, over);
		for (const [n, stroke] of more.entries()) {
			await all.pass(500);
			await paint(n < 45 ? ben : cat, stroke);
		}
		await settled(all);
		expect(wrong(all, [covered, over, ...more])).toEqual([]);
	});

	test('what was taken back and done again without a connection stays, however much is painted after it', async () => {
		const { all, people: [ann, ben] } = await start(10, ['ann', 'ben'], { message: 50, upload: 100 });
		await all.pass();
		const again = at(0, 300), gone = { ...at(1, 340), there: false }, other = at(2, 1500);
		const more = Array.from({ length: 40 }, (_, n) => at(n + 3, 400 + 20 * n)); // more than can be taken back
		await paint(ann, again);
		ann.app.boardStore.undo();
		await all.pass();
		ann.disconnect();
		ann.app.boardStore.redo(); ann.app.boardStore.undo(); ann.app.boardStore.redo();
		await paint(ann, gone);
		ann.app.boardStore.undo(); ann.app.boardStore.redo(); ann.app.boardStore.undo();
		for (const stroke of more) await paint(ann, stroke);
		await paint(ben, other);
		await settled(all);
		expect(wrong(all, [again, gone, other, ...more])).toEqual([]);
	});

	test('a picture that is not in the saved board gives way to it', async () => {
		const { all, people: [ann, ben] } = await start(8, ['ann', 'ben'], { message: 50, upload: 0 });
		await all.pass();
		const strokes = [at(0, 300)], { id } = all.board.layers[1], { line } = ann, emit = line!.emit;
		all.pictures.set('theirs', { width: 10, height: 10, points: new Map([[8192 + 1, 0xff000001]]) });
		line!.emit = (event: string, payload: Any) => {
			if (event === 'whiteboard:snapshot') {
				// It reaches Ann before the answer to her save does.
				all.hear(ben.line!, 'whiteboard:patch', { patch: { op: 'layer:update', id, changes: { assetId: 'theirs', assetUrl: '/theirs', assetOffsetX: 0, assetOffsetY: 0, holds: ['theirs'] } } });
				line!.emit = emit;
			}
			emit.call(line, event, payload);
		};
		await paint(ann, strokes[0]);
		await settled(all);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('it says so when a stroke cannot be put on the picture of somebody else', async () => {
		const { all, people: [ann, ben] } = await start(7, ['ann', 'ben'], { message: 50, upload: 100 });
		await all.pass();
		const strokes = [at(0, 300)], [main, layer] = all.board.layers;
		let held: string[] = [];
		ann.app.paintHeld.subscribe((boards: string[]) => { held = boards; });
		await paint(ann, strokes[0]);
		await all.pass(500);
		expect(held).toEqual([]);
		ann.files = false;
		all.pictures.set('theirs', { width: 10, height: 10, points: new Map() });
		ben.line!.emit('whiteboard:snapshot', { document: { ...all.board, layers: [main, { ...layer, assetId: 'theirs', assetUrl: '/theirs', assetOffsetX: 0, assetOffsetY: 0, holds: ['theirs'] }] } });
		await all.pass(1000);
		expect(held).toEqual([BOARD]);
		await settled(all);
		expect(held).toEqual([]);
		expect(wrong(all, strokes)).toEqual([]);
	});

	test('a layer that a backup brought to another board has its own paint there', async () => {
		const { all, people: [ann] } = await start(1, ['ann'], { message: 50, upload: 200 });
		await all.pass();
		await paint(ann, at(0, 300));
		await settled(all);
		const { id } = ann.paintLayer(), { app } = ann, saved = savedPaint(all).assetId;
		ann.leave();
		app.boardStore.setBoardId('other');
		app.boardStore.addLayer({ id, name: 'Paint', mode: 'raster' });
		await all.pass();
		app.beginRasterStroke(id);
		app.paintRasterDab(id, 500, 100, 2, '#ff0000', 1, 1, 1, false);
		void app.commitRasterLayer('other', id);
		await all.pass();
		const there = app.boardStore.getLayer('other', id);
		expect([...stored(all, there).keys()].every((point) => Math.abs(Math.floor(point / 8192) - 100) < 3)).toBe(true);
		expect(stored(all, there).size).toBeGreaterThan(0);
		expect([all.pictures.size, savedPaint(all).assetId]).toEqual([2, saved]);
	});

	test.each([
		['', ['ann', 'ben'], { message: 300, upload: 2000 }, 150, []],
		[', on slow lines', ['ann', 'ben'], { message: 8000, upload: 15_000 }, 100, [4284, 4696]],
		[', and a third one', ['ann', 'ben', 'carl'], { message: 2000, upload: 4000 }, 50, [369, 719]],
		[', while the server refuses or drops some of it', ['ann', 'ben'], { message: 8000, upload: 15_000, refused: 0.1, dropped: 0.1 }, 100, []],
		[', one of them with an old page', ['ann', 'old-ben'], { message: 300, upload: 2000 }, 100, []],
		[', on an older server', ['ann', 'ben'], { message: 300, upload: 2000, old: true }, 150, []],
		[', on slow lines to an older server', ['ann', 'ben'], { message: 8000, upload: 15_000, old: true }, 100, [4284, 4696]],
		[', and a third one, on an older server', ['ann', 'ben', 'carl'], { message: 2000, upload: 4000, old: true }, 50, [369, 719]],
		[', while an older server refuses or drops some of it', ['ann', 'ben'], { message: 8000, upload: 15_000, refused: 0.1, dropped: 0.1, old: true }, 100, []]
	] as Array<[string, string[], Lines, number, number[]]>)('in any order: painting, taking back, erasing, breaks, leaving and coming back%s', async (_, names, lines, seeds, more) => {
		const found: Array<[number, string[]]> = [];
		for (const seed of [...Array.from({ length: seeds }, (_, n) => n + 1), ...more]) {
			const faults = await play(seed, names, lines, 40);
			if (faults.length) found.push([seed, faults]);
		}
		expect(found).toEqual([]);
	}, 30_000);
});
