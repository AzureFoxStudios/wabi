import { expect, test } from 'bun:test';
import { InOrder } from './inOrder';

/** Pieces with these numbers come in this order; `null`: a moment goes by in which none comes. What is played, in its order. */
function played(...numbers: (number | null)[]): number[] {
	const all: number[] = [];
	let run: (() => void) | null = null;
	const row = new InOrder<number>((number) => all.push(number), (then) => { run = then; return () => { run = null; }; });
	for (const number of numbers) if (number === null) { const then = run as (() => void) | null; run = null; then?.(); } else row.came(number, number);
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

test('a new row begins at once, also when its beginning was lost, and an old app has no numbers', () => {
	expect(played(0, 1, 2, 4, 0, 1, 2)).toEqual([0, 1, 2, 4, 0, 1, 2]);
	expect(played(0, 1, 900, 2, 3)).toEqual([0, 1, 900, 2, 3]);
	expect(played(0, 0, 0)).toEqual([0, 0, 0]);
});
