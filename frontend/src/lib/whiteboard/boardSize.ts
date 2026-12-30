// How much of a board a server keeps, and how much of that is taken.

/** The most bytes of one board. The server refuses to save a larger one. */
export const BOARD_BYTES = 2 * 1024 * 1024;
/** The most bytes of one live change. The server refuses one over 128 KB. */
export const CHANGE_BYTES = 120_000;

const utf8 = new TextEncoder();

/** How many bytes the server counts for this. */
export const bytesOf = (value: unknown): number => utf8.encode(JSON.stringify(value)).length;

const known = new WeakMap<object, number>();

function measured(thing: object, measure: () => number): number {
	const before = known.get(thing);
	if (before !== undefined) return before;
	const bytes = measure();
	known.set(thing, bytes);
	return bytes;
}

/** The same for one thing on a board, with the comma after it. None of them is ever changed, only replaced, so each is measured once. */
export const bytesOfOne = (one: object): number => measured(one, () => bytesOf(one) + 1);
export const bytesOfList = (list: readonly object[]): number => measured(list, () => list.reduce<number>((sum, one) => sum + bytesOfOne(one), 0));
