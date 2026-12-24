import { expect, test } from 'bun:test';
import type { Message } from './socket-types';
import { createMessageRowKeys } from './messageRowKeys';

const row = (id: string, clientMessageId?: string) => ({ id, clientMessageId }) as Message;
const mine = 'optimistic:room:1:a';

test('a row keeps its key when the server confirms the message', () => {
	const keys = createMessageRowKeys();
	expect(keys([row('m1'), row(mine, mine)])).toEqual(['m1', mine]);
	expect(keys([row('m1'), row('m2', mine)])).toEqual(['m1', mine]);
	expect(keys([row('m0'), row('m1'), row('m2', mine), row('m3')])).toEqual(['m0', 'm1', mine, 'm3']);
});

test('a confirmed message nobody saw being sent here has the key of its id', () => {
	expect(createMessageRowKeys()([row('m2', mine)])).toEqual(['m2']);
	const keys = createMessageRowKeys();
	keys([row(mine, mine)]);
	keys([]); // another room, or scrolled out of the window
	expect(keys([row('m2', mine)])).toEqual(['m2']);
});

test('no two rows ever share a key', () => {
	const keys = createMessageRowKeys();
	keys([row(mine, mine)]);
	// The copy still being sent beside the confirmed one, in both orders.
	expect(new Set(keys([row(mine, mine), row('m2', mine)])).size).toBe(2);
	expect(new Set(keys([row('m2', mine), row(mine, mine)])).size).toBe(2);
	// Two confirmed messages that name the same sending: only the first one was drawn as it.
	expect(keys([row('m2', mine), row('m3', mine)])).toEqual([mine, 'm3']);
	expect(keys([row('m3', mine), row('m2', mine)])).toEqual(['m3', mine]);
});
