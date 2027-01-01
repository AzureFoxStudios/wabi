import { expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Lines, type Person } from './boardPeople.fixture';

// A layer that is deleted takes along what is on it, and a step back brings all of it back, whoever drew it. What the
// others drew on it that had not arrived yet where it was deleted stays, and is on the layer again when that comes back.

type Any = any;
const rect = (id: string, layerId: string, more = {}) =>
	({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, zIndex: 1, opacity: 1, strokeColor: '#111111', layerId, updatedAt: 1, ...more });
const LAYERS = [{ id: 'low', name: 'Low' }, { id: 'sketch', name: 'Sketch of Ben', opacity: 0.4, blendMode: 'multiply' }, { id: 'high', name: 'High' }];

async function open(names: string[], lines: Lines = { message: 20, upload: 50 }, seed = 1, layers: Any[] = LAYERS) {
	const all = new BoardPeople(seed, lines);
	all.board = {
		boardId: BOARD, version: 1, viewport: { x: 0, y: 0, zoom: 1 }, activeLayerId: 'sketch',
		layers: layers.map((layer, order) => ({ opacity: 1, createdAt: 1, ...layer, order })), elements: layers.map(({ id }) => rect(`on ${id}`, id))
	};
	const people: Person[] = [];
	for (const name of names) people.push(await all.person(name));
	for (const one of people) one.open();
	await all.pass();
	return { all, people, stores: people.map(({ app }) => app.boardStore) };
}
const lies = ({ elements }: Any): Record<string, string> => Object.fromEntries(elements.map(({ id, layerId }: Any) => [id, layerId]));
const names = ({ layers }: Any): string[] => [...layers].sort((a: Any, b: Any) => a.order - b.order).map(({ id }: Any) => id);
const boards = (all: BoardPeople): Any[] => [all.board, ...all.people.map((person) => person.board())];
const everywhere = async (all: BoardPeople, check: (board: Any) => void) => { await all.pass(); for (const board of boards(all)) check(board); };

test('everything on it goes for everybody, and comes back where it was and as it was', async () => {
	const { all, people: [, ben], stores: [hers, his] } = await open(['ann', 'ben', 'old carl']);
	his.addElement(rect('bens', 'sketch', { zIndex: 7 }));
	await all.pass();
	his.updateElement('bens', { locked: true });
	await all.pass();
	const plain = (board: Any) => JSON.parse(JSON.stringify(board.layers.find(({ id }: Any) => id === 'sketch'), (key, value) => key === 'updatedAt' ? undefined : value));
	const before = plain(all.board), bens = all.board.elements.find(({ id }: Any) => id === 'bens');
	hers.select(['on sketch', 'on low']);
	hers.deleteLayer('sketch');
	expect(ben.board().elements).toHaveLength(4);
	expect(all.people[0].place().selected).toEqual(['on low']);
	await everywhere(all, (board) => expect([names(board), lies(board)]).toEqual([['low', 'high'], { 'on low': 'low', 'on high': 'high' }]));
	hers.undo();
	await everywhere(all, (board) => {
		expect([names(board), lies(board)]).toEqual([['low', 'sketch', 'high'], { 'on low': 'low', 'on sketch': 'sketch', 'on high': 'high', bens: 'sketch' }]);
		expect(plain(board)).toMatchObject(before);
		expect(board.elements.find(({ id }: Any) => id === 'bens')).toMatchObject({ zIndex: 7, locked: bens.locked, x: bens.x });
	});
	hers.redo();
	await everywhere(all, (board) => expect([names(board), Object.keys(lies(board)).length]).toEqual([['low', 'high'], 2]));
});

test('a full layer goes at once, in more than one message', async () => {
	const { all, stores: [hers] } = await open(['ann', 'ben']);
	all.board = { ...all.board, version: 2, elements: Array.from({ length: 2500 }, (_, nth) => rect(`thing ${nth}`, 'sketch')) };
	for (const { line } of all.people) line!.say('whiteboard:snapshot', { document: all.board });
	await all.pass();
	const ann = all.people[0], sent = ann.sent.length;
	hers.deleteLayer('sketch');
	await all.pass(100);
	expect(all.people[1].board().elements).toHaveLength(0);
	expect(ann.sent.slice(sent).map(({ payload }) => payload.patch?.op)).toEqual(['delete', 'delete', 'delete', 'layer:delete']);
	hers.undo();
	await everywhere(all, (board) => expect(board.elements).toHaveLength(2500));
});

test('a layer with a lock on what is on it stays, and so does the last one', async () => {
	const { stores: [hers] } = await open(['ann']);
	const there = () => all().layers.length, all = () => hers.getSnapshotDocument();
	for (const lock of ['locked', 'lockPixels', 'lockPosition']) {
		hers.updateLayer('sketch', { [lock]: true });
		hers.deleteLayer('sketch');
		expect([lock, there(), all().elements.length]).toEqual([lock, 3, 3]);
		hers.updateLayer('sketch', { [lock]: false });
	}
	for (const id of ['sketch', 'high', 'low']) hers.deleteLayer(id);
	expect([there(), Object.keys(lies(all()))]).toEqual([1, ['on low']]);
});

test('a link on another layer goes with its part, and comes back with it', async () => {
	const { all, stores: [hers] } = await open(['ann', 'ben']);
	const part = (id: string, layerId: string) => ({ ...rect(id, layerId), type: 'flow-node', role: 'store', label: id });
	hers.addElement(part('one', 'sketch'));
	hers.addElement(part('two', 'high'));
	hers.addElement({ ...rect('link', 'high'), type: 'flow-link', fromId: 'one', toId: 'two' });
	hers.deleteLayer('sketch');
	await everywhere(all, (board) => expect(Object.keys(lies(board)).sort()).toEqual(['on high', 'on low', 'two']));
	hers.undo();
	await everywhere(all, (board) => expect(lies(board)).toMatchObject({ one: 'sketch', link: 'high', two: 'high' }));
});

test('what somebody drew on it that had not arrived yet stays, and is on it again when it comes back', async () => {
	const wrong: string[] = [];
	for (const who of ['ben', 'old ben']) for (let seed = 1; seed <= 60; seed++) {
		const { all, stores: [hers, his] } = await open(['ann', who, 'carl'], { message: 600, upload: 50 }, seed);
		// Sometimes Ben's save is there first, sometimes Ann's.
		his.addElement(rect('late', 'sketch'));
		await all.pass(all.chance() < 0.5 ? 0 : 1800 + all.chance() * 900);
		const known = 'late' in lies(all.people[0].board());
		hers.deleteLayer('sketch');
		await all.pass();
		// Saved by a page that saves whole boards it may lie on the lowest layer.
		const may = who === 'ben' ? ['sketch'] : ['sketch', 'low'], on = () => boards(all).map((board) => lies(board).late);
		if (on().some((layer) => known ? layer : !may.includes(layer))) wrong.push(`${who} ${seed}: ${on()}`);
		hers.undo();
		await all.pass();
		for (const board of boards(all)) if (lies(board)['on sketch'] !== 'sketch' || !may.includes(lies(board).late) || !names(board).includes('sketch')) { wrong.push(`${who} ${seed} back: ${JSON.stringify(lies(board))}`); break; }
	}
	expect(wrong).toEqual([]);
});

test('when only the news that the layer is gone arrives, or an older page deletes it, all others have the same as whoever did', async () => {
	const { all, people: [, ben], stores: [hers, his] } = await open(['ann', 'ben', 'old carl']);
	all.loses = (to, event, { patch }) => to === ben.line && event === 'whiteboard:patch' && patch.op === 'delete';
	hers.deleteLayer('sketch');
	await all.pass(1000);
	expect([names(ben.board()), lies(ben.board())['on sketch']]).toEqual([['low', 'high'], 'sketch']);
	await everywhere(all, (board) => expect(lies(board)).toEqual({ 'on low': 'low', 'on high': 'high' }));
	// A page from before says no more than that the layer is gone. Its save never comes.
	all.loses = () => false;
	all.people[2].app.emitLayerDeletePatch(BOARD, 'high');
	await all.pass(30_000);
	for (const store of [hers, his]) expect([names(store.getSnapshotDocument()), lies(store.getSnapshotDocument())]).toEqual([['low'], { 'on low': 'low', 'on high': 'high' }]);
});

test('whoever drew on it is on it again when it comes back, unless they picked another one', async () => {
	const { all, people: [ann, ben, carl], stores: [hers, , carls] } = await open(['ann', 'ben', 'carl']);
	const on = () => [ann, ben, carl].map((person) => person.place().layer);
	expect(on()).toEqual(['sketch', 'sketch', 'sketch']);
	hers.deleteLayer('sketch');
	await all.pass();
	expect(on()).toEqual(['low', 'low', 'low']);
	carls.setActiveLayerId('high');
	ben.app.boardStore.addElement(rect('meanwhile', 'low'));
	await all.pass();
	hers.undo();
	await all.pass();
	expect(on()).toEqual(['sketch', 'sketch', 'high']);
	await everywhere(all, (board) => expect(lies(board).meanwhile).toBe('low'));
});

test('deleted without a connection, what others did on it meanwhile stays, and a step back puts it on the layer again', async () => {
	const { all, people: [ann], stores: [hers, his] } = await open(['ann', 'ben']);
	hers.addElement(rect('hers', 'sketch'));
	await all.pass();
	ann.disconnect();
	await all.pass(4000);
	hers.deleteLayer('sketch');
	his.updateElement('on sketch', { x: 50 });
	his.addElement(rect('new', 'sketch'));
	await all.pass(4000);
	await ann.connect();
	await everywhere(all, (board) => expect([names(board), lies(board)]).toEqual([['low', 'high'], { 'on low': 'low', 'on high': 'high', 'on sketch': 'sketch', new: 'sketch' }]));
	hers.undo();
	await everywhere(all, (board) => {
		expect([names(board), lies(board)]).toEqual([['low', 'sketch', 'high'], { 'on low': 'low', 'on high': 'high', 'on sketch': 'sketch', hers: 'sketch', new: 'sketch' }]);
		expect(board.elements.find(({ id }: Any) => id === 'on sketch').x).toBe(50);
	});
});

test('what is drawn before the board has arrived lies on one of its layers', async () => {
	const { all } = await open(['ann'], { message: 3000, upload: 0 }), ben = await all.person('ben');
	ben.open();
	ben.app.boardStore.addElement(rect('early', ben.place().layer));
	await everywhere(all, (board) => expect(lies(board).early).toBe('sketch'));
});

test('what was moved to another layer before it was deleted stays, also while whoever moved it goes on drawing', async () => {
	const { all, stores: [hers, his] } = await open(['ann', 'ben', 'old carl']);
	his.select(['on sketch']);
	his.assignSelectionToLayer('high');
	for (let nth = 0; nth < 5; nth++) {
		his.addElement(rect(`more ${nth}`, 'low'));
		await all.pass(1000);
	}
	expect(all.board.version).toBe(1);
	hers.deleteLayer('sketch');
	await everywhere(all, (board) => expect(lies(board)).toMatchObject({ 'on sketch': 'high', 'more 4': 'low' }));
});

test('what somebody erased on a layer that is gone since is on it again when both come back', async () => {
	const { all, stores: [hers, his] } = await open(['ann', 'ben']);
	his.deleteElements(['on sketch']);
	await all.pass();
	hers.deleteLayer('sketch');
	await all.pass();
	his.undo();
	await everywhere(all, (board) => expect(lies(board)['on sketch']).toBe('sketch'));
	his.setActiveLayerId('high');
	his.duplicateElements(['on sketch']);
	expect(Object.entries(lies(his.getSnapshotDocument())).find(([id]) => !id.startsWith('on '))?.[1]).toBe('high');
	hers.undo();
	await everywhere(all, (board) => expect([names(board), lies(board)['on sketch']]).toEqual([['low', 'sketch', 'high'], 'sketch']));
});

test('a layer that somebody locked after it came back does not go again', async () => {
	const { all, stores: [hers, his] } = await open(['ann', 'ben']);
	hers.deleteLayer('sketch');
	hers.undo();
	await all.pass();
	his.setLayerLocked('sketch', true);
	await all.pass();
	hers.redo();
	await everywhere(all, (board) => expect([names(board).length, lies(board)['on sketch']]).toEqual([3, 'sketch']));
	// It waits until the lock is open, and nothing else goes in its place.
	his.setLayerLocked('sketch', false);
	his.select(['on sketch']);
	his.assignSelectionToLayer('high');
	his.addElement(rect('bens', 'high'));
	await all.pass();
	hers.redo();
	await everywhere(all, (board) => expect([names(board), lies(board)]).toEqual([['low', 'high'], { 'on low': 'low', 'on high': 'high', 'on sketch': 'high', bens: 'high' }]));
});

test('undo takes back what this person did, also when somebody has locked the layer since', async () => {
	const { all, stores: [hers, his] } = await open(['ann', 'ben']);
	hers.addElement(rect('hers', 'low'));
	hers.addLayer({ id: 'new', name: 'New' });
	await all.pass();
	his.setLayerLocked('new', true);
	await all.pass();
	hers.undo();
	await everywhere(all, (board) => expect([names(board), lies(board).hers]).toEqual([['low', 'sketch', 'high'], 'low']));
});

test('a paint layer comes back with its newest paint, whatever an old backup put there in between', async () => {
	const { all, people: [ann], stores: [hers] } = await open(['ann', 'ben'], { message: 20, upload: 50 });
	const { id } = hers.addRasterLayer('Paint'), layer = () => hers.getSnapshotDocument().layers.find((one: Any) => one.id === id);
	await ann.stroke(100, 100, '#ff0000');
	await all.pass();
	// A backup brings its pictures as new files.
	const old = { ...layer(), assetId: 'of-the-backup', holds: ['of-the-backup'] };
	await ann.stroke(200, 200, '#00ff00');
	await all.pass();
	const newest = layer().assetId;
	hers.deleteLayer(id);
	await all.pass();
	hers.bringBack({ elements: [], layers: [old] });
	await all.pass();
	hers.undo();
	await all.pass();
	hers.undo();
	await all.pass();
	expect([newest !== old.assetId, layer().assetId, ann.screen(id).size]).toEqual([true, newest, 48]);
});

test('a paint layer comes back with what somebody had painted there before they left', async () => {
	for (const wait of [0, 10, 30, 100, 300]) for (const looksAway of [false, true]) {
		const { all, people: [ann, ben], stores: [hers] } = await open(['ann', 'ben'], { message: 20, upload: 50 }, 1 + wait);
		const { id } = hers.addRasterLayer('Paint');
		await ann.stroke(100, 100, '#ff0000');
		await all.pass();
		ben.app.boardStore.setActiveLayerId(id);
		await ben.stroke(200, 200, '#00ff00');
		ben.leave();
		await all.pass(wait);
		hers.deleteLayer(id);
		await all.pass();
		if (looksAway) {
			ann.leave();
			await all.pass();
			ann.open();
			await all.pass();
		}
		ann.app.boardStore.undo();
		await all.pass();
		expect([wait, looksAway, ann.screen(id).size]).toEqual([wait, looksAway, 48]);
	}
});

test('what its owner puts back long after somebody erased it stays', async () => {
	const { all, people: [, ben], stores: [hers, his] } = await open(['ann', 'ben']);
	his.addElement(rect('bens', 'sketch'));
	await all.pass(300);
	hers.deleteLayer('sketch');
	await all.pass(11 * 60_000);
	// Nobody hears of it before it is saved, as with a backup.
	all.loses = (_, event, { patch }) => event === 'whiteboard:patch' && patch.op === 'create';
	ben.app.boardStore.addElement(rect('bens', 'low'));
	await everywhere(all, (board) => expect(lies(board).bens).toBe('low'));
});

/** Ann deletes layers and takes that back, the others draw on whatever layer they see. The answer is what is wrong at the end. */
async function play(seed: number, who: string[], lines: Lines, breaks: boolean): Promise<string[]> {
	const { all, people, stores: [hers] } = await open(who, lines, seed, Array.from({ length: 5 }, (_, nth) => ({ id: `layer ${nth}`, name: `${nth}` })));
	const there = new Map<string, string>(Object.entries(lies(all.board))), old = who.some((name) => name.startsWith('old')), layers = new Set(names(all.board));
	const steps: Array<{ layer: string; ids: Array<[string, string]> }> = [], [ann, ...others] = people;
	for (let step = 0; step < 30; step++) {
		await all.pass(all.chance() ** 2 * 8000);
		const what = all.chance();
		if (what < 0.25) {
			const board = ann.board(), layer = all.one(names(board));
			if (board.layers.length < 2) continue;
			const ids = Object.entries(lies(board)).filter(([, on]) => on === layer);
			hers.deleteLayer(layer);
			steps.push({ layer, ids });
			for (const [id] of ids) there.delete(id);
			layers.delete(layer);
		} else if (what < 0.45) {
			const last = steps.pop();
			if (!last) continue;
			hers.undo();
			for (const [id, on] of last.ids) there.set(id, on);
			layers.add(last.layer);
		} else if (what < 0.85 || !breaks) {
			const person = all.one(others), board = person.board(), own = Object.keys(lies(board)).filter((id) => id.startsWith(`${person.name} `));
			if (own.length && all.chance() < 0.3) person.app.boardStore.updateElement(all.one(own), { x: step });
			else {
				const id = `${person.name} ${step}`;
				there.set(id, all.one(names(board)));
				person.app.boardStore.addElement(rect(id, there.get(id)!));
			}
		} else if (what < 0.92) all.one(people).disconnect();
		else await all.one(people).connect();
	}
	await all.pass(5000);
	for (const person of people) await person.connect();
	await all.pass();
	const found: string[] = [], same = (board: Any) => JSON.stringify([names(board), Object.entries(lies(board)).sort()]);
	for (const [index, board] of boards(all).entries()) {
		const by = index ? people[index - 1].name : 'the server', on = lies(board), lost = [...there].filter(([id]) => !(id in on)).map(([id]) => id);
		if (lost.length) found.push(`${by} lacks ${lost}`);
		// A page that saves whole boards can have put what lies on no layer on the lowest one.
		const moved = old ? [] : [...there].filter(([id, layer]) => id in on && on[id] !== layer);
		if (moved.length) found.push(`${by} has on another layer ${moved}`);
		const gone = [...layers].filter((id) => !names(board).includes(id));
		if (gone.length) found.push(`${by} lacks the layers ${gone}`);
		// Without a connection nobody hears that what they have just drawn was erased where it had arrived.
		const back = breaks ? [] : [...Object.keys(on).filter((id) => !there.has(id)), ...names(board).filter((id) => !layers.has(id))];
		if (back.length) found.push(`${by} still has ${back}`);
		if (same(board) !== same(all.board)) found.push(`${by} has another board: ${same(board)}, the server ${same(all.board)}`);
	}
	return found;
}

test.each([
	['three people', ['ann', 'ben', 'carl'], { message: 300, upload: 0 }, false, 150],
	['three people, slow lines', ['ann', 'ben', 'carl'], { message: 8000, upload: 0 }, false, 100],
	['three people whose connections break', ['ann', 'ben', 'carl'], { message: 1000, upload: 0 }, true, 100],
	['one of them with an old page', ['ann', 'old ben', 'carl'], { message: 300, upload: 0 }, false, 150],
	['an older server', ['ann', 'ben'], { message: 300, upload: 0, old: true }, false, 100]
] as Array<[string, string[], Lines, boolean, number]>)('nothing is lost while layers go and come back: %s', async (_, who, lines, breaks, seeds) => {
	const found: Array<[number, string[]]> = [];
	for (let seed = 1; seed <= seeds * Number(process.env.MANY ?? 1); seed++) {
		const faults = await play(seed, who, lines, breaks);
		if (faults.length) found.push([seed, faults]);
	}
	expect([found.length, found.slice(0, 3)]).toEqual([0, []]);
}, 600_000);
