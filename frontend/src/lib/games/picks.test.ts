import { expect, test } from 'bun:test';
import { sharedSelection, type GameBoard, type GameSelection } from './model';
import { boardWith, findRows, picksChanged, rebase, savePicks, startPicks } from './picks';

const game = (key: string, more: Partial<GameSelection> = {}): GameSelection => ({ ...sharedSelection({ key: `steam:${key}`, title: `Game ${key}` }), ...more });
const board = (entries: GameSelection[], revision = 'a'): GameBoard => ({ revision, entries, steamId: null, showSteamLink: true });
const keys = (games: readonly GameSelection[]) => games.map(({ key, visibility }) => `${key.slice(6)}${visibility === 'private' ? '-' : ''}`);

test('picks go first in their order, and private games stay as they are', () => {
	const draft = startPicks(board([game('1'), game('2', { visibility: 'private' }), game('3')]));
	expect(picksChanged(draft)).toBe(false);
	draft.picks = [draft.picks[1], game('4'), draft.picks[0]];
	expect(picksChanged(draft)).toBe(true);
	expect(keys(boardWith(draft))).toEqual(['3', '4', '1', '2-']);
});

test('a game taken off leaves the board, unless something was written about it', () => {
	const draft = startPicks(board([game('1'), game('2', { note: 'Main: Zeus' }), game('3', { tags: ['Casual'] })]));
	draft.picks = [];
	expect(keys(boardWith(draft))).toEqual(['2-', '3-']);
	expect(boardWith(draft)[0].note).toBe('Main: Zeus');
});

test('the same game from Steam takes the place of the one typed in', () => {
	const typed = { ...game('10'), key: 'local:0', title: 'Balatro', note: 'Naneinf' };
	const draft = startPicks(board([typed]));
	draft.picks = [{ ...typed, key: 'steam:2379780' }];
	draft.replaced = ['local:0'];
	expect(boardWith(draft)).toEqual([{ ...typed, key: 'steam:2379780' }]);
});

test('a change made somewhere else is kept, with and without a draft', () => {
	const old = board([game('1'), game('2')]), now = board([game('2'), game('5'), game('6', { visibility: 'private' })], 'b');
	expect(rebase(startPicks(old), now)).toEqual(startPicks(now));
	const draft = startPicks(old);
	draft.picks = [game('3'), game('1')];
	const next = rebase(draft, now);
	expect(next.base.revision).toBe('b');
	expect(keys(next.picks)).toEqual(['3', '1', '5']);
	expect(keys(boardWith(next))).toEqual(['3', '1', '5', '6-']);
});

test('saving lays the picks over a board that changed, once, and gives up on anything else', async () => {
	const draft = startPicks(board([game('1')]));
	draft.picks = [game('1'), game('2')];
	const refuse = (status: number) => Object.assign(new Error('no'), { status });
	const sent: { revision: string; entries: GameSelection[]; showSteamLink: boolean }[] = [];
	const client = (put: () => void) => ({
		active: () => true, dispose: () => {},
		request: async (_: string, method = 'GET', body?: unknown) => {
			if (method === 'GET') return board([game('1'), game('9')], 'b');
			sent.push(body as typeof sent[number]);
			put();
			return board((body as typeof sent[number]).entries, 'c');
		}
	}) as never;
	const saved = await savePicks(client(() => { if (sent.length === 1) throw refuse(409); }), draft);
	expect(sent.map(({ revision, entries }) => [revision, keys(entries)])).toEqual([['a', ['1', '2']], ['b', ['1', '2', '9']]]);
	expect(sent[1].showSteamLink).toBe(true);
	expect(picksChanged(saved)).toBe(false);
	await expect(savePicks(client(() => { throw refuse(400); }), draft)).rejects.toThrow('no');
	await expect(savePicks(client(() => { throw refuse(409); }), draft)).rejects.toThrow('no');
});

test('a play time is never part of what is saved', () => {
	expect(JSON.stringify(sharedSelection({ key: 'steam:1', title: 'One', minutes: 5000 }))).not.toMatch(/minutes|5000/);
});

test('typing balatro finds Balatro, and Enter picks it', () => {
	const store = [{ key: 'steam:1', title: 'Balatro Night' }, { key: 'steam:2379780', title: 'Balatro' }];
	const rows = findRows('  baLatro ', [], store, new Set());
	expect(rows.map(({ title, from }) => [title, from])).toEqual([['Balatro', 'steam'], ['Balatro Night', 'steam']]);
	expect(findRows('balat', [], store, new Set()).at(-1)).toEqual({ key: '', title: 'balat', from: 'typed', taken: false });
});

test('your own library comes first, each game once, and a game that is on already says so', () => {
	const library = [{ key: 'steam:3', title: 'Dead Cells', minutes: 900 }, { key: 'steam:2', title: 'Hades', minutes: 600 }, { key: 'steam:4', title: 'Hades II', minutes: 60 }];
	const store = [{ key: 'steam:4', title: 'Hades II' }, { key: 'steam:2', title: 'Hades' }, { key: 'steam:5', title: "Hades' Star" }];
	const rows = findRows('hades', library, store, new Set(['steam:4']));
	expect(rows.map(({ key, from, taken }) => [key, from, taken])).toEqual([['steam:2', 'library', false], ['steam:4', 'library', true], ['steam:5', 'steam', false]]);
	expect(findRows('  ', library, store, new Set())).toEqual([]);
	expect(findRows('Mario Kart 8', library, [], new Set())).toEqual([{ key: '', title: 'Mario Kart 8', from: 'typed', taken: false }]);
});
