import { expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Lines, type Person } from './boardPeople.fixture';

// On slow lines saves, the answers to them, the board the app asks for and what is drawn meanwhile cross in every
// order. Everybody changes only what is their own: at the end the server has each thing as its owner left it.

type Any = any;

async function play(seed: number, names: string[], lines: Lines, steps: number, breaks: boolean): Promise<string[]> {
	const all = new BoardPeople(seed, lines), things = new Map<string, { x: number; owner: Person }>(), people: Person[] = [];
	all.board = { boardId: BOARD, version: 3, layers: [{ id: 'layer-default', name: 'Main', order: 0, createdAt: 1 }], elements: [] };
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
			things.set(id, { x: 0, owner: person });
			boardStore.addElement({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, zIndex: 0, layerId: 'layer-default' });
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
	const there = (elements: Any[]) => elements.map(({ id, x }) => `${id} at ${x}`).sort().join(', ');
	const wanted = there([...things].map(([id, { x }]) => ({ id, x }))), found: string[] = [];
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
