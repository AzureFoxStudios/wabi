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
const ME = () => 'https://one.example|1';
const pick = (id: string) => (memory: ReturnType<typeof emptyMemory>) => applyPick(memory, id);

test('two places that show the same call have the same picks, and another call has its own', () => {
	const picks = tilePicks(calls('a', 'b'), shelf(), ME);
	const seen: string[][] = [];
	picks.subscribe((all) => seen.push(picks.of('a', all).picked));
	picks.change('a', pick('user-2'));
	expect(seen).toEqual([[], ['user-2']]);
	expect([picks.of('a').picked, picks.of('b').picked]).toEqual([['user-2'], []]);
});

test('nothing changed, nobody is told', () => {
	const picks = tilePicks(calls('a'), shelf(), ME);
	picks.change('a', pick('user-2'));
	let told = -1;
	picks.subscribe(() => told++);
	picks.change('a', (memory) => memory);
	expect(told).toBe(0);
});

test('the page is loaded again: that leaves the call, and whoever comes back soon finds it as it was', () => {
	const kept = shelf();
	let now = 1_000;
	const before = tilePicks(calls('a'), kept, ME, () => now);
	before.change('a', pick('user-2'));
	before.left();
	const running = calls(), after = tilePicks(running, kept, ME, () => (now += 60_000));
	running.set(new Map([['a', { lifecycle: 'joining' }]]));
	expect(after.of('a').picked).toEqual(['user-2']);
	expect(after.of('a')).toEqual(before.of('a')); // and nothing about when it ended
});

test('whoever leaves begins the next call in the same room with nobody picked, also right after it', () => {
	const kept = shelf(), running = calls('a'), picks = tilePicks(running, kept, ME);
	picks.change('a', pick('user-2'));
	running.set(new Map());
	expect(get(picks).size).toBe(0);
	expect(kept.data.size).toBe(0);
	running.set(new Map([['a', { lifecycle: 'joining' }]]));
	expect(picks.of('a')).toEqual(emptyMemory());
});

test('a line that was lost: back within ten minutes it is the same call, later it is another one, and so it is when the clock was set back', () => {
	for (const [away, picked] of [[KEPT_MS - 1, ['user-2']], [KEPT_MS + 1, []], [-1, []]] as const) {
		const kept = shelf(), running = calls('a');
		let now = 1_000;
		const picks = tilePicks(running, kept, ME, () => now), is = (lifecycle: string) => running.set(new Map([['a', { lifecycle }]]));
		picks.change('a', pick('user-2'));
		is('reconnecting'); is('joining'); is('failed');
		running.set(new Map()); // it did not get through, and the app gave up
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

test('whoever leaves while the line is lost has left as well', () => {
	for (const last of ['reconnecting', 'joining']) {
		const kept = shelf(), running = calls('a'), picks = tilePicks(running, kept, ME);
		picks.change('a', pick('user-2'));
		running.set(new Map([['a', { lifecycle: 'reconnecting' }]]));
		running.set(new Map([['a', { lifecycle: last }]]));
		running.set(new Map());
		expect(kept.data.size).toBe(0);
		running.set(new Map([['a', { lifecycle: 'joining' }]]));
		expect(picks.of('a')).toEqual(emptyMemory());
	}
});

test('a call with the same id on another server, or of another account in this tab, has its own picks', () => {
	const kept = shelf();
	let who = 'https://one.example|1';
	const picks = tilePicks(calls('a'), kept, () => who);
	picks.change('a', pick('user-2'));
	picks.left(); // the page is loaded again for the other one
	for (who of ['https://two.example|1', 'https://one.example|2']) expect(tilePicks(calls('a'), kept, () => who).of('a')).toEqual(emptyMemory());
	who = 'https://one.example|1';
	expect(tilePicks(calls('a'), kept, () => who).of('a').picked).toEqual(['user-2']);
});

test('signed out in the middle of a call: nothing of it is left behind', () => {
	const kept = shelf(), running = calls('a');
	let who = 'https://one.example|1';
	const picks = tilePicks(running, kept, () => who);
	picks.change('a', pick('user-2'));
	who = 'https://one.example|null';
	running.set(new Map());
	expect(kept.data.size).toBe(0);
});

test('only ids are kept; a broken note or a browser that keeps nothing does no harm', () => {
	const kept = shelf(), picks = tilePicks(calls('a', 'b'), kept, ME);
	picks.change('a', pick('user-2'));
	expect([...kept.data.keys()]).toEqual(['wabi.call-tiles:https://one.example|1:a']);
	expect(JSON.parse([...kept.data.values()][0])).toEqual({ ...emptyMemory(), picked: ['user-2'] });
	for (const broken of ['{', 'null', '{"picked":4}', '[]']) {
		kept.data.set('wabi.call-tiles:https://one.example|1:b', broken);
		expect(picks.of('b')).toEqual(emptyMemory());
	}
	const refuses = () => { throw new Error('no'); };
	const none = tilePicks(calls('a'), { getItem: refuses, setItem: refuses, removeItem: refuses }, ME);
	none.change('a', pick('user-2'));
	expect(none.of('a').picked).toEqual(['user-2']);
});
