import { expect, test } from 'bun:test';
import { ProjectCardQueue } from './projectCardQueue';

const card = (taskId: string, status = 'todo') => ({ taskId, status, isArchived: status === 'archived' });
function visits() {
	const data = new Map<string, string>();
	return (server = 'https://one.test', user = 1, board = 'plan') =>
		new ProjectCardQueue(server, user, board, {
			getItem: key => data.get(key) ?? null,
			setItem: (key, value) => { data.set(key, value); }
		});
}

test('a first successful read is silent, even when the board is empty or has archived cards', () => {
	const visit = visits();
	const first = visit();
	expect(first.observe([card('a'), card('b', 'archived')])).toBeNull();
	expect(visit().observe([card('b'), card('a', 'done')])).toBeNull();
	const empty = visit('other');
	expect(empty.observe([])).toBeNull();
	expect(empty.observe([card('c')])?.added).toEqual(['c']);
});

test('filters, missing rows, edits, duplicates and archive restores cannot manufacture arrivals', () => {
	const visit = visits();
	const board = visit();
	board.observe([card('old'), card('hidden', 'scrapped')]);
	expect(board.observe([])).toBeNull();
	expect(board.observe([card('old', 'done')])).toBeNull();
	const next = visit();
	expect(next.observe([card('hidden'), card('old'), card('new'), card('new')])?.added).toEqual(['new']);
	expect(next.observe([card('new', 'archived')])?.queue).toEqual([]);
	expect(next.observe([card('new')])).toBeNull();
});

test('each server, account and board has its own baseline and undismissed queue', () => {
	const visit = visits();
	visit().observe([card('old')]);
	const rows = [card('old'), card('a'), card('b')];
	for (const other of [visit('https://two.test'), visit(undefined, 2), visit(undefined, 1, 'other')]) {
		expect(other.observe(rows)).toBeNull();
	}
	expect(visit().observe(rows)?.added).toEqual(['a', 'b']);
	const returned = visit();
	expect(returned.observe(rows)).toEqual({ queue: ['a', 'b'], added: [], transient: false, slam: false });
	returned.dismiss(['a', 'b']);
	expect(visit().observe(rows)).toBeNull();
});

test('a local create lands only once after a failed refresh, without clearing an earlier stack', () => {
	const visit = visits();
	const board = visit();
	board.observe([]);
	board.observe([card('other')]);
	board.createdHere('mine');
	// Failed loads never call observe. An eventual read can also lag the receipt.
	expect(board.observe([card('other')])).toBeNull();
	const rows = [card('other'), card('mine')];
	expect(board.observe(rows)).toMatchObject({ queue: ['other'], added: ['mine'], transient: true });
	expect(board.observe(rows)).toBeNull();
	expect(visit().observe(rows)?.queue).toEqual(['other']);
});

test('a local create before the first valid read does not spotlight any old cards', () => {
	const board = visits()();
	board.createdHere('mine');
	expect(board.observe([card('old'), card('mine')])).toMatchObject({ queue: [], added: ['mine'], transient: true });
});

test('a mixed batch stays together, with a minute of quiet even across a dismissal and reload', () => {
	const visit = visits();
	const board = visit();
	board.observe([]);
	board.createdHere('mine');
	expect(board.observe([card('mine'), card('theirs')], 1000)).toEqual({
		queue: ['mine', 'theirs'], added: ['mine', 'theirs'], transient: false, slam: true
	});
	board.dismiss(['mine', 'theirs']);
	const next = visit();
	expect(next.observe([card('a')], 60_999)?.slam).toBe(false);
	expect(next.observe([card('b')], 120_999)?.slam).toBe(true);
});

test('blocked or malformed browser storage degrades to a silent in-memory baseline', () => {
	for (const getItem of [() => '{', () => '{"seen":"x"}', () => { throw Error(); }]) {
		const board = new ProjectCardQueue('one', 1, 'plan', { getItem, setItem() { throw Error(); } });
		expect(board.observe([card('old')])).toBeNull();
		expect(board.observe([card('old'), card('new')])?.added).toEqual(['new']);
		expect(board.observe([card('old'), card('new')])).toBeNull();
	}
});

test('dismissing puts away what was shown, not the cards that waited behind it', () => {
	const visit = visits();
	const board = visit();
	board.observe([]);
	board.observe([card('a')]);
	board.observe([card('a'), card('b')]);
	expect(board.dismiss(['a'])).toEqual(['b']);
	expect(visit().observe([card('a'), card('b')])?.queue).toEqual(['b']);
});

test('a stack dismissed in one tab stays away in the other, and later cards reach both', () => {
	const visit = visits();
	const [one, two] = [visit(), visit()];
	one.observe([]); two.observe([]);
	const rows = [card('a')];
	expect(one.observe(rows)?.added).toEqual(['a']);
	expect(two.observe(rows)?.added).toEqual(['a']);
	one.dismiss(['a']);
	expect(two.observe(rows)).toMatchObject({ queue: [], added: [] });
	rows.push(card('b'));
	expect(two.observe(rows)?.queue).toEqual(['b']);
	// Another write of the first tab, which has not met b yet, does not lose it.
	one.dismiss([]);
	expect(one.observe(rows)?.queue).toEqual(['b']);
	expect(visit().observe(rows)?.queue).toEqual(['b']);
	// Dismissed there before this tab saw it.
	rows.push(card('c'));
	one.observe(rows); one.dismiss(['b', 'c']);
	expect(two.observe(rows)).toMatchObject({ queue: [], added: [] });
	expect(visit().observe(rows)).toBeNull();
});
