import { beforeEach, describe, expect, test } from 'bun:test';
import { BOARD, BoardPeople, type Person } from './boardPeople.fixture';

// A server keeps 2 MB of a board and no more, and it can refuse what somebody drew. What it does not take is still on
// that person's page: they are told, the page does not close without a question, and the others go on as before.

type Any = any;
const LARGEST = 2 * 1024 * 1024;
const note = (id: string, size = 10, letter = 'x') => ({ id, type: 'text', x: 0, y: 0, width: 10, height: 10, text: letter.repeat(size), zIndex: 0, layerId: 'main', updatedAt: 1 });
const add = (person: Person, id: string, size?: number, letter?: string) => person.app.boardStore.addElement(note(id, size, letter));
const erase = (person: Person, id: string) => person.app.boardStore.deleteElements([id]);
const ids = ({ elements }: Any) => elements.map(({ id }: Any) => id).sort();
const names = ({ sent }: Person) => sent.map(({ event, payload }) => payload.patch ? `${event} ${payload.patch.op}` : event.replace(/^whiteboard:(snapshot|save)$/, 'a save'));
/** What this person's app sends while something is done. */
async function sends(person: Person, act: () => unknown): Promise<string[]> {
	const before = person.sent.length;
	await act();
	return names(person).slice(before);
}

/** Everything holds with an older server too, which takes only whole boards. */
let old = false;
/** Ann and Ben have a board open with notes of these sizes. */
async function annAndBen(sizes: number[], largest = LARGEST, seed = 1) {
	const all = new BoardPeople(seed, { message: 50, upload: 50, largest, old });
	all.board = { boardId: BOARD, version: 1, layers: [{ id: 'main', name: 'Main', order: 0 }], elements: sizes.map((size, n) => note(`old ${n}`, size)) };
	const ann = await all.person('ann'), ben = await all.person('ben');
	for (const one of [ann, ben]) one.open();
	await all.pass();
	return { all, ann, ben };
}

describe.each([['', false], [', on an older server', true]] as const)('a board that is full%s', (_, isOld) => {
	beforeEach(() => { old = isOld; });
	test('says how full it is, also when somebody else fills it', async () => {
		const { all, ann, ben } = await annAndBen([500_000]);
		expect(ann.now('boardFill')).toBeCloseTo(500_000 / LARGEST, 2);
		add(ben, 'more', 1_200_000);
		await all.pass();
		expect(ann.now('boardFill')).toBeCloseTo(1_700_000 / LARGEST, 2);
		erase(ben, 'old 0');
		await all.pass(100);
		expect(ann.now('boardFill')).toBeCloseTo(1_200_000 / LARGEST, 2);
	});

	test('keeps what no longer fits on the page of whoever drew it, and the others go on saving', async () => {
		const { all, ann, ben } = await annAndBen([1_500_000, 500_000]);
		expect(await sends(ann, async () => { add(ann, 'too much', 100_000); await all.pass(); })).toEqual([]);
		expect(ids(ann.board())).toContain('too much');
		expect(ann.now('boardFill')).toBeGreaterThan(1);
		expect([ann.asksBeforeClosing(), ben.asksBeforeClosing()]).toEqual([true, false]);
		add(ben, 'fits');
		await all.pass();
		for (const board of [all.board, ben.board()]) expect(ids(board)).toEqual(['fits', 'old 0', 'old 1']);
		expect(ids(ann.board())).toEqual(['fits', 'old 0', 'old 1', 'too much']);
	});

	test('saves it by itself when somebody else makes room', async () => {
		const { all, ann, ben } = await annAndBen([1_500_000, 500_000]);
		add(ann, 'too much', 100_000);
		await all.pass();
		erase(ben, 'old 1');
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['old 0', 'too much']);
		expect(ann.asksBeforeClosing()).toBe(false);
	});

	test('saves it when whoever drew it makes room, and what they moved meanwhile', async () => {
		const { all, ann, ben } = await annAndBen([1_500_000, 500_000]);
		add(ann, 'too much', 100_000);
		expect(await sends(ann, async () => { ann.app.boardStore.updateElement('old 0', { x: 77 }); await all.pass(); })).toEqual([]);
		erase(ann, 'old 1');
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) {
			expect(ids(board)).toEqual(['old 0', 'too much']);
			expect(board.elements.find(({ id }: Any) => id === 'old 0').x).toBe(77);
		}
		expect([ann.asksBeforeClosing(), ann.now('boardFill') < 1]).toEqual([false, true]);
	});

	test('is not lost by leaving it: closing the page asks, and it is there for whoever comes back', async () => {
		const { all, ann, ben } = await annAndBen([1_500_000, 500_000]);
		add(ann, 'too much', 100_000);
		await all.pass();
		ann.leave();
		await all.pass();
		expect(ann.asksBeforeClosing()).toBe(true);
		// Nobody is sent boards of 2 MB for something that may never fit.
		expect(ann.line!.joined).toBe(false);
		erase(ben, 'old 1');
		await all.pass();
		ann.open();
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['old 0', 'too much']);
		ann.leave();
		await all.pass();
		expect(ann.asksBeforeClosing()).toBe(false);
	});

	test('of a server that keeps less than the app thinks: it is tried once, or not at all if the server said so', async () => {
		const { all, ann, ben } = await annAndBen([3000], 5000);
		expect((await sends(ann, async () => { add(ann, 'too much', 3000); await all.pass(); })).filter((one) => one === 'a save')).toHaveLength(isOld ? 1 : 0);
		expect(ann.now('boardFill')).toBeGreaterThan(1);
		expect(ann.asksBeforeClosing()).toBe(true);
		erase(ann, 'old 0');
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['too much']);
		expect(ann.asksBeforeClosing()).toBe(false);
	});

	test('an older app shows what the server does not keep: nobody else is held up by it', async () => {
		const { all, ann, ben } = await annAndBen([1_900_000]);
		for (let n = 0; n < 3; n++) ann.line!.emit('whiteboard:patch', { patch: { op: 'create', element: note(`never saved ${n}`, 90_000) } });
		await all.pass();
		add(ben, 'fits');
		await all.pass();
		expect(ids(all.board)).toContain('fits');
		expect([ben.now('boardFill') < 1, ben.asksBeforeClosing()]).toEqual([true, false]);
	});

	test('while something of their own is too much, they still see what others do, but not what nobody can save', async () => {
		const { all, ann, ben } = await annAndBen([1_950_000]);
		add(ann, 'too much', 110_000);
		const says = (element: Any) => ben.line!.emit('whiteboard:patch', { patch: { op: 'create', element } });
		says(note('small', 1000));
		says(note('never saved', 100_000));
		await all.pass();
		expect(ids(ann.board())).toEqual(['old 0', 'small', 'too much']);
		erase(ann, 'too much');
		add(ann, 'fits');
		await all.pass();
		expect(ids(all.board)).toEqual(['fits', 'old 0', 'small']);
	});

	test('two people fill the last place at once: one of them is told, and everybody else goes on', async () => {
		for (const seed of [1, 2, 3, 4, 5, 6]) {
			const { all, ann, ben } = await annAndBen([1_950_000], LARGEST, seed), cat = await all.person('cat');
			cat.open();
			await all.pass();
			add(ann, 'from ann', 90_000);
			add(ben, 'from ben', 90_000);
			await all.pass();
			const [kept, other] = ids(all.board).includes('from ann') ? [ann, ben] : [ben, ann];
			expect(ids(all.board)).toEqual([`from ${kept.name}`, 'old 0']);
			expect([kept, other, cat].map((one) => one.asksBeforeClosing())).toEqual([false, true, false]);
			expect(ids(other.board())).toEqual(['from ann', 'from ben', 'old 0']);
			add(cat, 'fits');
			await all.pass();
			for (const board of [all.board, kept.board(), cat.board()]) expect(ids(board)).toEqual(['fits', `from ${kept.name}`, 'old 0']);
		}
	});

	test('a change too large for the live connection comes with the saved board, and nobody hears of an error', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		// Three bytes for each letter.
		add(ann, 'long', 45_000, 'ก');
		await all.pass();
		for (let n = 0; n < 5; n++) add(ann, `part ${n}`);
		ann.app.boardStore.updateElementsBatch(Array.from({ length: 5 }, (_, n) => ({ id: `part ${n}`, partial: { text: 'ก'.repeat(15_000) } })));
		await all.pass();
		expect(ann.said).toEqual([]);
		expect(ids(ben.board())).toEqual(['long', 'old 0', 'part 0', 'part 1', 'part 2', 'part 3', 'part 4']);
		expect(ben.board().elements.find(({ id }: Any) => id === 'part 4').text).toHaveLength(15_000);
	});
});

describe.each([['', false], [', on an older server', true]] as const)('what the server refuses%s', (_, isOld) => {
	beforeEach(() => { old = isOld; });
	test('is said, stays on the page, and closing it asks, also after leaving the board', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		all.refuses = 'RESTRICTED';
		add(ann, 'one');
		await all.pass(500);
		// The live change was refused, so a save will be too.
		expect(ann.now('boardRefused')).toBe('RESTRICTED');
		expect(await sends(ann, async () => { add(ann, 'two'); await all.pass(); })).toEqual(['a save']);
		expect(ann.now('boardRefused')).toBe('RESTRICTED');
		expect(ids(ann.board())).toEqual(['old 0', 'one', 'two']);
		expect([ann.asksBeforeClosing(), ben.asksBeforeClosing()]).toEqual([true, false]);
		ann.leave();
		await all.pass();
		expect([ann.asksBeforeClosing(), ann.now('boardRefused')]).toEqual([true, null]);
		expect(ids(ben.board())).toEqual(['old 0']);

		all.refuses = '';
		ann.open();
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['old 0', 'one', 'two']);
		expect([ann.asksBeforeClosing(), ann.now('boardRefused')]).toEqual([false, null]);
	});

	test('is saved when whoever drew it tries again', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		all.refuses = 'RULES_REQUIRED';
		add(ann, 'one');
		await all.pass();
		ann.app.tryBoardAgain(BOARD);
		expect(ann.now('boardRefused')).toBe(null);
		await all.pass();
		expect(ann.now('boardRefused')).toBe('RULES_REQUIRED');
		all.refuses = '';
		ann.app.tryBoardAgain(BOARD);
		await all.pass();
		for (const board of [all.board, ben.board()]) expect(ids(board)).toEqual(['old 0', 'one']);
		// And what comes next goes live again.
		expect(await sends(ann, async () => { add(ann, 'two'); await all.pass(500); })).toEqual(['whiteboard:patch create']);
		expect(ann.now('boardRefused')).toBe(null);
	});

	test('was drawn without a connection, by somebody who may only look when it is back', async () => {
		const { all, ann } = await annAndBen([10]);
		ann.disconnect();
		await all.pass();
		add(ann, 'one');
		all.looksOnly = true;
		// Nothing goes out that would only be refused.
		expect(await sends(ann, async () => { await ann.connect(); await all.pass(); })).toEqual(['whiteboard:join']);
		expect([ann.now('boardRefused'), ann.now('boardSyncError')]).toEqual(['READ_ONLY', 'READ_ONLY']);
		expect(ann.asksBeforeClosing()).toBe(true);
		expect(ids(all.board)).toEqual(['old 0']);
	});

	test('the owner changes the rules while a save is under way: it is saved all the same', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		add(ann, 'one');
		while (!names(ann).includes('a save')) await all.pass(1);
		all.rule({ access: 'open', writeAccess: 'anyone', drawRole: 'participants', drawRoles: ['artists'] });
		await all.pass();
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['old 0', 'one']);
		expect([ann.now('boardRefused'), ann.now('boardSyncError'), ann.asksBeforeClosing()]).toEqual([null, null, false]);
		expect(ann.board().policy.drawRoles).toEqual(['artists']);
	});

	test('whoever may draw again can, without opening the board again, and what they drew is saved', async () => {
		const { all, ann } = await annAndBen([10]);
		all.looksOnly = true;
		add(ann, 'one');
		await all.pass();
		expect([ann.now('boardRefused'), ann.now('boardSyncError')]).toEqual(['READ_ONLY', 'READ_ONLY']);
		all.looksOnly = false;
		all.rule({ drawRoles: ['artists'] });
		await all.pass();
		expect(ids(all.board)).toEqual(['old 0', 'one']);
		expect([ann.now('boardRefused'), ann.now('boardSyncError')]).toEqual([null, null]);
	});

	test('the server says that somebody may draw, and still does not take it: it is asked once, not again and again', async () => {
		const { all, ann } = await annAndBen([10]);
		all.refuses = 'READ_ONLY';
		const sent = await sends(ann, async () => { add(ann, 'one'); await all.pass(); });
		expect(sent.filter((one) => one === 'whiteboard:join')).toHaveLength(1);
		expect([ann.now('boardRefused'), ann.now('boardSyncError'), ann.asksBeforeClosing()]).toEqual(['FAILED', null, true]);
		all.refuses = '';
		ann.app.tryBoardAgain(BOARD);
		await all.pass();
		expect(ids(all.board)).toEqual(['old 0', 'one']);
		expect(ann.now('boardRefused')).toBe(null);
	});

	test('because it is too much for now is saved later by itself', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		all.refuses = 'too_much_written';
		add(ann, 'one');
		await all.pass(20_000);
		expect(ann.now('boardRefused')).toBe('too_much_written');
		all.refuses = '';
		await all.pass(150_000);
		for (const board of [all.board, ann.board(), ben.board()]) expect(ids(board)).toEqual(['old 0', 'one']);
		expect([ann.asksBeforeClosing(), ann.now('boardRefused')]).toEqual([false, null]);
	});

	test('is no longer said once nothing of it is left', async () => {
		const { all, ann, ben } = await annAndBen([10]);
		ann.app.boardStore.updateElement('old 0', { x: 5 });
		all.refuses = 'RESTRICTED';
		await all.pass();
		expect(ann.now('boardRefused')).toBe('RESTRICTED');
		all.refuses = '';
		erase(ben, 'old 0');
		await all.pass();
		expect([ann.now('boardRefused'), ann.asksBeforeClosing()]).toEqual([null, false]);
	});

	test('is no longer said once it is erased again, and closing the page asks nothing', async () => {
		const { all, ann } = await annAndBen([10]);
		all.refuses = 'RESTRICTED';
		add(ann, 'one');
		await all.pass();
		expect(ann.now('boardRefused')).toBe('RESTRICTED');
		erase(ann, 'one');
		expect(ann.now('boardRefused')).toBe(null);
		await all.pass();
		expect([ann.now('boardRefused'), ann.now('boardSyncError'), ann.asksBeforeClosing()]).toEqual([null, null, false]);
		ann.leave();
		await all.pass();
		expect(ann.asksBeforeClosing()).toBe(false);
	});

	test('is no longer said once it is put back as it was, or erased while the server is asked who may draw', async () => {
		const { all, ann } = await annAndBen([10]);
		all.refuses = 'RESTRICTED';
		ann.app.boardStore.updateElement('old 0', { x: 5 });
		await all.pass();
		expect(ann.now('boardRefused')).toBe('RESTRICTED');
		ann.app.boardStore.updateElement('old 0', { x: 0 });
		expect([ann.now('boardRefused'), ann.asksBeforeClosing()]).toEqual([null, false]);

		all.refuses = '';
		all.looksOnly = true;
		add(ann, 'one');
		const joins = () => names(ann).filter((one) => one === 'whiteboard:join').length, before = joins();
		while (joins() === before) await all.pass(1);
		erase(ann, 'one');
		await all.pass();
		expect([ann.now('boardRefused'), ann.now('boardSyncError'), ann.asksBeforeClosing()]).toEqual([null, 'READ_ONLY', false]);
	});

	test('is not sent over and over after much was moved so fast that the server left it out', async () => {
		const { all, ann } = await annAndBen([10]);
		all.lines.refused = 1;
		for (let n = 0; n < 20; n++) { ann.app.boardStore.updateElement('old 0', { x: n }); await all.pass(60); }
		all.lines.refused = 0;
		await all.pass();
		all.refuses = 'RESTRICTED';
		const sent = await sends(ann, async () => { add(ann, 'one'); await all.pass(); });
		expect(sent.filter((one) => one === 'a save').length).toBeLessThan(3);
		expect([ann.now('boardRefused'), ann.asksBeforeClosing()]).toEqual(['RESTRICTED', true]);
	});

	test('whoever may no longer draw is told that, and nothing else before it', async () => {
		const { all, ann } = await annAndBen([10]), said: Any[] = [];
		ann.app.boardRefused.subscribe((code: Any) => said.push(code));
		all.looksOnly = true;
		for (const id of ['one', 'two', 'three']) { add(ann, id); await all.pass(5); }
		await all.pass();
		expect(said).toEqual([null, 'READ_ONLY']);
	});

	test('a board that is not opened can be asked for again', async () => {
		const { all, ann } = await annAndBen([10]);
		ann.leave();
		await all.pass();
		all.closed = 'NOT_FOUND';
		ann.open();
		await all.pass();
		expect(ann.now('boardSyncError')).toBe('NOT_FOUND');
		all.closed = '';
		ann.app.tryBoardAgain(BOARD);
		await all.pass();
		expect(ann.now('boardSyncError')).toBe(null);
		expect(ids(ann.board())).toEqual(['old 0']);
	});
});
