import { expect, test } from 'bun:test';
import { inTimeOrder } from './historyWindow';
import type { Message } from './socket-types';

const row = (id: string, timestamp: number) => ({ id, timestamp }) as Message;
const ids = (rows: Message[]) => rows.map((each) => each.id).join('');

// Bots and imports post several messages in one millisecond, and a page can end between two of them.
test('two messages of one millisecond keep their order where two pages meet', () => {
	const held = [row('c', 5), row('d', 6)];
	expect(ids(inTimeOrder(held, [row('a', 4), row('b', 5)]))).toBe('abcd');
	expect(ids(inTimeOrder(held, [row('e', 6), row('f', 7)]))).toBe('cdef');
});

test('a hole is filled in its place, and an empty side changes nothing', () => {
	expect(ids(inTimeOrder([row('a', 1), row('d', 9)], [row('b', 3), row('c', 4)]))).toBe('abcd');
	expect(ids(inTimeOrder([], [row('a', 1)])) + ids(inTimeOrder([row('b', 1)], []))).toBe('ab');
});
