/** What this person picked in a call stays for as long as the call lasts, on this device. */
import { expect, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { tilePicks, KEPT_MS } from './callTilePicks';
import { applyPick, emptyMemory } from './callTileOrder';

const shelf = () => {
	const data = new Map<string, string>();
	return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) };
};
const calls = (...ids: string[]) => writable<ReadonlyMap<string, { lifecycle?: string }>>(new Map(ids.map((id) => [id, { lifecycle: 'connected' }])));
const pick = (id: string) => (memory: ReturnType<typeof emptyMemory>) => applyPick(memory, id);

test('two places that show the same call have the same picks, and another call has its own', () => {
	const picks = tilePicks(calls('a', 'b'), shelf());
	const seen: string[][] = [];
	picks.subscribe((all) => seen.push(picks.of('a', all).picked));
	picks.change('a', pick('user-2'));
	expect(seen).toEqual([[], ['user-2']]);
	expect([picks.of('a').picked, picks.of('b').picked]).toEqual([['user-2'], []]);
});

test('nothing changed, nobody is told', () => {
	const picks = tilePicks(calls('a'), shelf());
	picks.change('a', pick('user-2'));
	let told = -1;
	picks.subscribe(() => told++);
	picks.change('a', (memory) => memory);
	expect(told).toBe(0);
});

test('the page is loaded again: that leaves the call, and whoever comes back soon finds it as it was', () => {
	const kept = shelf();
	let now = 1_000;
	const before = tilePicks(calls('a'), kept, () => now);
	before.change('a', pick('user-2'));
	before.left();
	const running = calls(), after = tilePicks(running, kept, () => (now += 60_000));
	running.set(new Map([['a', { lifecycle: 'joining' }]]));
	expect(after.of('a').picked).toEqual(['user-2']);
	expect(after.of('a')).toEqual(before.of('a')); // and nothing about when it ended
});

test('whoever leaves begins the next call in the same room with nobody picked, also right after it', () => {
	const kept = shelf(), running = calls('a'), picks = tilePicks(running, kept);
	picks.change('a', pick('user-2'));
	running.set(new Map());
	expect(get(picks).size).toBe(0);
	expect(kept.data.size).toBe(0);
	running.set(new Map([['a', { lifecycle: 'joining' }]]));
	expect(picks.of('a')).toEqual(emptyMemory());
});

test('a line that was lost: back within ten minutes it is the same call, later it is another one', () => {
	for (const [away, picked] of [[KEPT_MS - 1, ['user-2']], [KEPT_MS + 1, []]] as const) {
		const kept = shelf(), running = calls('a');
		let now = 1_000;
		const picks = tilePicks(running, kept, () => now), is = (lifecycle: string) => running.set(new Map([['a', { lifecycle }]]));
		picks.change('a', pick('user-2'));
		is('reconnecting'); is('joining');
		running.set(new Map()); // it did not get through, and gave up
		now += away;
		is('joining');
		expect(picks.of('a').picked).toEqual([...picked]);
		// It is there again, and now this person leaves.
		is('connected');
		running.set(new Map());
		is('joining');
		expect(picks.of('a').picked).toEqual([]);
	}
});

test('only ids are kept; a broken note or a browser that keeps nothing does no harm', () => {
	const kept = shelf(), picks = tilePicks(calls('a', 'b'), kept);
	picks.change('a', pick('user-2'));
	expect([...kept.data.keys()]).toEqual(['wabi.call-tiles.a']);
	expect(JSON.parse([...kept.data.values()][0])).toEqual({ ...emptyMemory(), picked: ['user-2'] });
	for (const broken of ['{', 'null', '{"picked":4}', '[]']) {
		kept.data.set('wabi.call-tiles.b', broken);
		expect(picks.of('b')).toEqual(emptyMemory());
	}
	const refuses = () => { throw new Error('no'); };
	const none = tilePicks(calls('a'), { getItem: refuses, setItem: refuses, removeItem: refuses });
	none.change('a', pick('user-2'));
	expect(none.of('a').picked).toEqual(['user-2']);
});
