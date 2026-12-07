import { expect, test } from 'bun:test';
import { foldCommits } from './commitTimeline';

const at = (hash: string, message: string, minute: number) => ({ hash, message, authorId: 1, timestamp: minute * 60_000 });

test('a publish saved file by file reads as one row', () => {
	const rows = foldCommits([at('a', 'Test3', 50), at('b', 'Test 2', 42), at('c', 'Test 2', 42), at('d', 'Test 2', 41), at('e', 'Test 2', 10)]);
	expect(rows.map((row) => [row.hash, row.count])).toEqual([['a', 1], ['b', 3], ['e', 1]]);
});
test('the limit counts rows, not commits', () => {
	expect(foldCommits([at('a', 'x', 9), at('b', 'x', 9), at('c', 'y', 8), at('d', 'z', 7)], 2).map((r) => r.count)).toEqual([2, 1]);
});
