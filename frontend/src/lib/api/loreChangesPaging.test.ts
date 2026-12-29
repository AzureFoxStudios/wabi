import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

// The server gives the oldest 1,000 changes first. Read once, a large project had no file list for
// its newest commits.

let feed: { seq: number; path: string; action: string }[] = [];
let asked: number[] = [];
const page = 1000;
let stuck = false;
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
	const since = Number(new URL(String(input), 'https://a.test').searchParams.get('since'));
	asked.push(since);
	const changes = feed.filter((entry) => entry.seq > since).slice(0, page);
	return Response.json({ changes, latestSeq: stuck ? since : changes.at(-1)?.seq ?? since });
}, { preconnect: () => {} });
afterAll(() => { globalThis.fetch = realFetch; });
mock.module('$lib/socketConnection', () => ({ getSocket: () => null }));
const { getAllLoreChanges } = await import('./lore');
const entries = (count: number) => Array.from({ length: count }, (_, index) => ({ seq: (index + 1) * 3, path: `${index}.txt`, action: 'upload' }));

beforeEach(() => { feed = []; asked = []; stuck = false; });

test('every change arrives once, the newest too', async () => {
	feed = entries(2500);
	const all = await getAllLoreChanges('token', 5);
	expect(all.map((entry) => entry.seq)).toEqual(feed.map((entry) => entry.seq));
	expect(asked).toEqual([0, 3000, 6000, 7500]);
});

test('later only what came since is asked for', async () => {
	feed = entries(4);
	expect((await getAllLoreChanges('token', 5, 6)).map((entry) => entry.seq)).toEqual([9, 12]);
	expect(asked).toEqual([6, 12]);
});

test('an empty project is asked once', async () => {
	expect(await getAllLoreChanges('token', 5)).toEqual([]);
	expect(asked).toEqual([0]);
});

test('a server that repeats its cursor does not keep it asking', async () => {
	feed = entries(1); stuck = true;
	expect(await getAllLoreChanges('token', 5)).toHaveLength(1);
	expect(asked).toEqual([0]);
});
