import { describe, expect, test } from 'bun:test';
import { roomsAfterAnswer } from './channelListAnswer';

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
