import { describe, expect, test } from 'bun:test';
import { applyChange, changeOfThing, type BoardChange } from './boardChange';
import cases from './boardChange.cases.json';
import { BOARD, BoardPeople, type Person } from './boardPeople.fixture';

type Any = any;

describe('what changed on a board, put into the board as it was', () => {
	// The server does the same with the same cases (api/whiteboard_change.rs).
	test.each(cases.map((one) => [one.it, one] as const))('%s', (_, { board, change, then }) => {
		const before = structuredClone(board), next = applyChange(board as Any, change as Any, 8);
		expect(next as Any).toEqual(then && { ...then, version: 8 } as Any);
		expect(board).toEqual(before);
	});

	test('only the fields that differ', () => {
		const was = { id: 'a', x: 1, y: 2, points: [[1, 2]], strokeDash: [4], updatedAt: 5 };
		expect(changeOfThing('a', was, { ...was, x: 3, points: [[1, 2]], strokeDash: undefined, updatedAt: 9 })).toEqual({ id: 'a', set: { x: 3, updatedAt: 9 }, unset: ['strokeDash'] });
		expect(changeOfThing('a', was, { ...was, updatedAt: 9 })).toEqual({ id: 'a', set: {} });
		expect(changeOfThing('a', null, was)).toEqual({ id: 'a', put: was });
		expect(changeOfThing('a', was, null)).toEqual({ id: 'a', gone: true });
	});
});

const rect = (id: string, more = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, zIndex: 0, layerId: 'layer-default', ...more }) as Any;
async function board(names: string[], lines: Any = {}, elements: Any[] = [rect('one'), rect('two')]) {
	const all = new BoardPeople(1, { message: 50, upload: 0, ...lines });
	all.board = { boardId: BOARD, version: 3, layers: [{ id: 'layer-default', name: 'Main', order: 0, createdAt: 1 }], elements };
	const people: Person[] = [];
	for (const name of names) people.push(await all.person(name));
	for (const person of people) person.open();
	await all.pass();
	for (const person of people) person.sent.length = 0;
	return { all, people };
}
const saves = (person: Person) => person.sent.filter(({ event }) => event === 'whiteboard:save');
const names = (person: Person) => person.sent.map(({ event }) => event);
const at = (elements: Any[], id: string) => elements.find((one) => one.id === id);

describe('a save says only what changed', () => {
	test('one letter more on a full page is not the whole page again, for nobody', async () => {
		const page = Array.from({ length: 400 }, (_, n) => rect(`letter ${n}`, { points: Array.from({ length: 60 }, (_, m) => [m, n]) }));
		const { all, people: [ann, ben, old] } = await board(['ann', 'ben', 'old carl'], {}, page), heard = { ben: 0, old: 0 };
		for (const [name, person] of [['ben', ben], ['old', old]] as const) {
			const say = person.line!.say.bind(person.line);
			person.line!.say = (event: string, payload: Any) => { if (event !== 'whiteboard:patch') heard[name] += JSON.stringify(payload).length; say(event, payload); };
		}
		ann.app.boardStore.addElement(rect('new'));
		await all.pass();
		expect(saves(ann)).toHaveLength(1);
		expect(saves(ann)[0].bytes).toBeLessThan(600);
		expect(heard.ben).toBeLessThan(600);
		// An old page gets what it always got.
		expect(heard.old).toBeGreaterThan(100_000);
		for (const person of [ann, ben, old]) expect(person.board().elements.map(({ id }: Any) => id).sort()).toEqual(all.board.elements.map(({ id }: Any) => id).sort());
		expect(ann.app.boardStore.hasUnsaved(BOARD)).toBe(false);
	});

	test('somebody on a slow line is not sent back because others save something else all the time', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben'], { message: 6000 });
		for (let step = 0; step < 12; step++) {
			ben.app.boardStore.addElement(rect(`ben ${step}`));
			if (step === 3) ann.app.boardStore.updateElement('one', { x: 5 });
			await all.pass(2500);
		}
		await all.pass();
		expect(names(ann)).not.toContain('whiteboard:join');
		expect(saves(ann)).toHaveLength(1);
		expect(at(all.board.elements, 'one').x).toBe(5);
		expect(all.board.elements).toHaveLength(14);
	});

	test('both changed the same thing: the second one hears it, puts theirs on top and asks for no board', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben']);
		// Their live changes do not reach each other, their saves do.
		for (const { line } of [ann, ben]) { const emit = line!.emit.bind(line); line!.emit = (event: string, payload: Any) => { if (event !== 'whiteboard:patch') emit(event, payload); }; }
		ann.app.boardStore.updateElement('one', { fillColor: '#111111' });
		ben.app.boardStore.updateElement('one', { x: 7 });
		await all.pass();
		for (const { elements } of [all.board, ann.board(), ben.board()]) expect(at(elements, 'one')).toMatchObject({ fillColor: '#111111', x: 7 });
		expect([...names(ann), ...names(ben)]).not.toContain('whiteboard:join');
		expect(saves(ann).length + saves(ben).length).toBe(3);
	});

	test('what somebody is still moving does not jump back when another one saves something else', async () => {
		const { all, people: [ann, ben, carl] } = await board(['ann', 'ben', 'carl']);
		const seen: number[] = [];
		ben.app.boardStore.subscribe((state: Any) => { const x = at(state.elements, 'one')?.x; if (x !== seen.at(-1)) seen.push(x); });
		for (let x = 1; x <= 30; x++) {
			ann.app.boardStore.updateElement('one', { x });
			if (x % 10 === 0) carl.app.boardStore.updateElement('two', { y: x });
			await all.pass(300);
		}
		await all.pass();
		expect(seen).toEqual([...seen].sort((a, b) => a - b));
		expect([ben, carl].map((person) => at(person.board().elements, 'one').x)).toEqual([30, 30]);
	});

	test('what somebody drew whose page then died is saved by the others, but not at once', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben']);
		ann.app.boardStore.addElement(rect('last'));
		await all.pass(500);
		ann.disconnect();
		ben.app.boardStore.addElement(rect('soon'));
		await all.pass(4000);
		expect(all.board.elements.map(({ id }: Any) => id)).toEqual(['one', 'two', 'soon']);
		expect(ben.board().elements.map(({ id }: Any) => id).sort()).toEqual(['last', 'one', 'soon', 'two']);
		await all.pass();
		expect(all.board.elements.map(({ id }: Any) => id).sort()).toEqual(['last', 'one', 'soon', 'two']);
		expect(saves(ben)).toHaveLength(2);
	});

	test('a live change that was taken back, but which the others still see, is put right for them', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben']);
		ann.app.boardStore.updateElement('one', { x: 9 });
		await all.pass(500);
		expect(at(ben.board().elements, 'one').x).toBe(9);
		const emit = ann.line!.emit.bind(ann.line);
		ann.line!.emit = (event: string, payload: Any) => { if (event !== 'whiteboard:patch') emit(event, payload); };
		ann.app.boardStore.undo();
		await all.pass();
		expect([at(ben.board().elements, 'one').x, at(all.board.elements, 'one').x]).toEqual([0, 0]);
	});

	test('a page that misses one save notices it and asks for the board', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben']);
		const say = ben.line!.say.bind(ben.line);
		ben.line!.say = (event: string, payload: Any) => { if (event !== 'whiteboard:saved' && event !== 'whiteboard:patch') say(event, payload); };
		ann.app.boardStore.addElement(rect('missed'));
		await all.pass();
		ben.line!.say = say;
		ann.app.boardStore.addElement(rect('heard'));
		await all.pass();
		expect(names(ben)).toEqual(['whiteboard:join']);
		expect(ben.board().elements.map(({ id }: Any) => id).sort()).toEqual(['heard', 'missed', 'one', 'two']);
	});

	test('the server forgot who changed what: nothing is lost', async () => {
		const { all, people: [ann, ben] } = await board(['ann', 'ben'], { message: 3000 });
		ann.app.boardStore.updateElement('one', { x: 5 });
		ben.app.boardStore.updateElement('two', { x: 6 });
		for (let turn = 0; turn < 40; turn++) { await all.pass(250); all.changed.clear(); }
		await all.pass();
		expect([at(all.board.elements, 'one').x, at(all.board.elements, 'two').x]).toEqual([5, 6]);
	});

	test('the layer a new board starts with is saved with the first thing on it', async () => {
		const { all, people: [ann] } = await board(['ann'], {}, []);
		all.board = { ...all.board, layers: [], version: 4 };
		await ann.reload();
		await all.pass();
		ann.app.boardStore.addElement(rect('first'));
		await all.pass();
		expect(all.board.layers.map(({ id }: Any) => id)).toEqual(['layer-default']);
	});

	test('too fast: the server says so, and it is saved a little later', async () => {
		const { all, people: [ann] } = await board(['ann']);
		all.lines.refused = 1;
		ann.app.boardStore.addElement(rect('kept'));
		await all.pass(2500);
		all.lines.refused = 0;
		await all.pass();
		expect(at(all.board.elements, 'kept')).toBeTruthy();
		expect(ann.said).toEqual([]);
	});
});
