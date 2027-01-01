import { expect, test } from 'bun:test';
import { byItsTime, placePage } from './historyWindow';
import type { Message } from './socket-types';

/** 'c5 d6': two rows with the times 5 and 6. */
const rows = (text: string) => text.split(' ').filter(Boolean).map((each) => ({ id: each[0], timestamp: Number(each.slice(1)) }) as Message);
const placed = (held: string, page: string, older = false) => {
	const before = rows(held), fresh = rows(page);
	const shared = new Set(before.flatMap((row, index) => (fresh.some((each) => each.id === row.id) ? [index] : [])));
	return placePage(before, shared, fresh, older).map((row) => row.id).join('');
};

// Bots and imports post several messages in one millisecond, and a page can end between two of them.
test('two messages of one millisecond keep their order where two pages meet', () => {
	expect(placed('c5 d6', 'a4 b5', true)).toBe('abcd');
	expect(placed('c5 d6', 'e6 f7')).toBe('cdef');
	expect(placed('c5', 'd5 e6')).toBe('cde');
	expect(placed('b5', 'a5', true)).toBe('ab');
});

test('a page that shares rows with those held says how they follow each other', () => {
	expect(placed('c5 d6', 'b5 c5 d6 e6')).toBe('bcde');
	expect(placed('x5 c5', 'c5 d5')).toBe('xcd');
	// One arrived after the page was read.
	expect(placed('a4 z6', 'a4 y6')).toBe('ayz');
});

test('a row only this device has stays at its time and moves nobody', () => {
	expect(placed('r1 c5 d6', 'a4 b5', true)).toBe('rabcd');
	expect(placed('c5 r9', 'd6 e7')).toBe('cder');
});

test('a message the server has named goes in front of the latest ones that are later, and no further', () => {
	/** 'o7': sent here and not in the room yet. */
	const put = (text: string, id: string) => byItsTime(rows(text).map((row) => (row.id === 'o' ? { ...row, id: 'optimistic:1', deliveryState: 'sending' } : row)) as Message[], id)
		.map((row) => row.id[0]).join('');
	expect(put('a1 c5 d6 b3', 'b')).toBe('abcd');
	expect(put('a1 c5 o4 b3', 'b')).toBe('abco');
	// One moment: in the order they came. A date far ahead further back holds nothing up.
	expect(put('a1 c3 b3', 'b')).toBe('acb');
	expect(put('x9 a1 c5 b3', 'b')).toBe('xabc');
	expect(put('a1 o9 b3', 'b')).toBe('aob');
	expect(put('a1 c5', 'nobody')).toBe('ac');
});

test('a hole is filled in its place, and an empty side changes nothing', () => {
	expect(placed('a1 d9', 'b3 c4')).toBe('abcd');
	expect(placed('', 'a1') + placed('b1', '')).toBe('ab');
});
