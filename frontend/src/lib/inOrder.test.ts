import { expect, test } from 'bun:test';
import { InOrder } from './inOrder';

/** Pieces with these numbers come in this order, `[number, at]`: this one also says when it was sent; `null`: a moment goes by
 *  in which none comes. What is played, in its order. */
function played(...pieces: (number | [number: number, at: number] | null)[]): number[] {
	const all: number[] = [];
	let run: (() => void) | null = null;
	const row = new InOrder<{ number: number; at?: number }>(({ number }) => all.push(number), (then) => { run = then; return () => { run = null; }; });
	for (const piece of pieces) {
		if (piece === null) { const then = run as (() => void) | null; run = null; then?.(); continue; }
		const [number, at] = typeof piece === 'number' ? [piece] : piece;
		row.came(number, { number, at });
	}
	return all;
}

test('pieces that the server swapped are played in their order', () => {
	expect(played(0, 1, 2, 5, 3, 4, 6)).toEqual([0, 1, 2, 3, 4, 5, 6]);
	expect(played(0, 1, 2, 4, 6, 3, 5)).toEqual([0, 1, 2, 3, 4, 5, 6]);
});

test('one that does not come holds the others up for a moment only, and is not played behind them', () => {
	expect(played(0, 1, 2, 5, 4)).toEqual([0, 1, 2]);
	expect(played(0, 1, 2, 5, 4, null, 6)).toEqual([0, 1, 2, 4, 5, 6]);
	expect(played(0, 1, 2, 5, 4, null, 3, 6)).toEqual([0, 1, 2, 4, 5, 6]);
});

test('whoever comes later, or was not heard for a while, is heard at once', () => {
	expect(played(0, 1, 5_000, 5_001)).toEqual([0, 1, 5_000, 5_001]);
	expect(played(0, 1, 2, 4, 300, 301)).toEqual([0, 1, 2, 4, 300, 301]);
});

test('one that comes too late is not played behind them, and says when it was sent', () => {
	expect(played(0, 1, [2, 40], [5, 160], [4, 120], null, [3, 80], [6, 200])).toEqual([0, 1, 2, 4, 5, 6]);
	expect(played(0, 1, [2, 40], [4, 41], null, [3, 41], [5, 80])).toEqual([0, 1, 2, 4, 5]); // sent in the same millisecond
});

test('the last piece of the row before comes behind the beginning of the new one: nothing of the new one is lost', () => {
	const before = Array.from({ length: 23 }, (_, i): [number, number] => [i + 2, i * 40]);
	expect(played(0, 1, ...before, 0, [25, 920], 1, null, [2, 1_040], [3, 1_160], [4, 1_280]).slice(25)).toEqual([0, 1, 25, 2, 3, 4]);
});

test('a new row begins at once, also when its beginning was lost, and an old app has no numbers', () => {
	expect(played(0, 1, 2, 4, 0, 1, 2)).toEqual([0, 1, 2, 4, 0, 1, 2]);
	expect(played(0, 1, 900, 2, 3)).toEqual([0, 1, 900, 2, 3]);
	expect(played(0, 0, 0)).toEqual([0, 0, 0]);
});
