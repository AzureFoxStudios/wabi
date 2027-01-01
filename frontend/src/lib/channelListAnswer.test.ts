import { describe, expect, test } from 'bun:test';
import { roomOverKnown, roomsAfterAnswer } from './channelListAnswer';

const room = (id: string) => ({ id });
const ids = (rooms: Array<{ id: string }>) => rooms.map((entry) => entry.id);

describe('a channel list that was asked for a moment ago', () => {
	test('a chat started while the answer was on its way stays', () => {
		expect(ids(roomsAfterAnswer(new Set(['ch_1']), [room('ch_1'), room('dm-new')], [room('ch_1'), room('ch_2')]))).toEqual(['ch_1', 'ch_2', 'dm-new']);
	});
	test('a room that was listed before and is not in the answer goes', () => {
		expect(ids(roomsAfterAnswer(new Set(['ch_1', 'ch_2']), [room('ch_1'), room('ch_2')], [room('ch_1')]))).toEqual(['ch_1']);
	});
	test('a room removed while the answer was on its way does not come back', () => {
		expect(ids(roomsAfterAnswer(new Set(['ch_1', 'ch_2']), [room('ch_1')], [room('ch_1'), room('ch_2')]))).toEqual(['ch_1']);
	});
	test('a room in both is listed once', () => {
		expect(ids(roomsAfterAnswer(new Set(), [room('dm-new')], [room('dm-new')]))).toEqual(['dm-new']);
	});
});

describe('how long a room keeps its messages, after a slow answer', () => {
	const kept = (known: object | undefined, answered: object) => roomOverKnown(known, answered) as { autoDeleteAfter?: unknown; name?: string };
	test('a room that turns up brings its time along', () => {
		for (const autoDeleteAfter of ['7d', 'live', null]) expect(kept(undefined, { autoDeleteAfter }).autoDeleteAfter).toBe(autoDeleteAfter);
	});
	test('what a change said meanwhile is newer than the answer; the rest is taken from the answer', () => {
		expect(kept({ autoDeleteAfter: 'live', name: 'old' }, { autoDeleteAfter: '24h', name: 'new' })).toEqual({ autoDeleteAfter: 'live', name: 'new' });
		expect(kept({ autoDeleteAfter: null }, { autoDeleteAfter: '24h' }).autoDeleteAfter).toBeNull();
	});
	test('an answer without a time neither takes one away nor makes one up', () => {
		expect(kept({ autoDeleteAfter: '7d' }, {}).autoDeleteAfter).toBe('7d');
		expect('autoDeleteAfter' in kept({}, {})).toBe(false);
	});
});
