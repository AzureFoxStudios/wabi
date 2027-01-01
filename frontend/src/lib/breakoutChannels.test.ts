import { describe, expect, test } from 'bun:test';
import { upsertBreakoutRooms, removeBreakoutRooms } from './breakoutChannels';
import { sharedReorderBatch } from './channelReorder';
import type { Channel } from './socket-types';

function textChannel(id: string): Channel {
	return { id, name: `chan-${id}`, type: 'text' } as Channel;
}

describe('upsertBreakoutRooms', () => {
	test('appends new breakout rooms marked with isBreakout and parent', () => {
		const out = upsertBreakoutRooms([textChannel('main')], {
			parentChannelId: 'main',
			rooms: [
				{ id: 'br1', name: 'Main 1', breakoutIndex: 1 },
				{ id: 'br2', name: 'Main 2', breakoutIndex: 2 }
			]
		});
		expect(out).toHaveLength(3);
		const br1 = out.find((c) => c.id === 'br1')!;
		expect(br1.isBreakout).toBe(true);
		expect(br1.parentChannelId).toBe('main');
		expect(br1.type).toBe('voice');
		expect(br1.breakoutIndex).toBe(1);
	});

	test('merges flags when the channel already exists from the normal create flow', () => {
		const existing: Channel[] = [
			textChannel('main'),
			{ id: 'br1', name: 'br1', type: 'voice', isBreakout: false } as Channel
		];
		const out = upsertBreakoutRooms(existing, {
			parentChannelId: 'main',
			rooms: [{ id: 'br1', name: 'Main 1' }]
		});
		expect(out).toHaveLength(2);
		const br1 = out.find((c) => c.id === 'br1')!;
		expect(br1.isBreakout).toBe(true);
		expect(br1.parentChannelId).toBe('main');
	});

	test('falls back to the payload-level parentChannelId when a room omits it', () => {
		const out = upsertBreakoutRooms([], {
			parentChannelId: 'parent',
			rooms: [{ id: 'br1', name: 'Room' }]
		});
		expect(out[0].parentChannelId).toBe('parent');
	});

	test('a breakout room is Live, timed or kept as the server says, and says nothing when it does not', () => {
		const time = (list: Channel[], rooms: object[]) => upsertBreakoutRooms(list, { parentChannelId: 'main', rooms })[0];
		for (const autoDeleteAfter of ['live', '7d', null]) expect(time([], [{ id: 'br1', autoDeleteAfter }]).autoDeleteAfter as unknown).toBe(autoDeleteAfter);
		expect('autoDeleteAfter' in time([], [{ id: 'br1' }])).toBe(false);
		// An older server has it told by a change only: that word stays.
		const known = { id: 'br1', name: 'br1', type: 'voice', autoDeleteAfter: 'live' } as unknown as Channel;
		expect(time([known], [{ id: 'br1' }]).autoDeleteAfter as unknown).toBe('live');
	});

	test('skips rooms without ids and returns the same list for empty payloads', () => {
		const list = [textChannel('a')];
		expect(upsertBreakoutRooms(list, { rooms: [] })).toBe(list);
		expect(upsertBreakoutRooms(list, { rooms: [{ name: 'no-id' }] })).toBe(list);
	});
});

describe('removeBreakoutRooms', () => {
	test('removes exactly the closed room ids', () => {
		const list = [textChannel('main'), { id: 'br1', type: 'voice' } as Channel, textChannel('keep')];
		const out = removeBreakoutRooms(list, [{ id: 'br1' }]);
		expect(out.map((c) => c.id)).toEqual(['main', 'keep']);
	});

	test('returns the same list for empty or id-less payloads', () => {
		const list = [textChannel('a')];
		expect(removeBreakoutRooms(list, [])).toBe(list);
		expect(removeBreakoutRooms(list, [{ name: 'no-id' }])).toBe(list);
		expect(removeBreakoutRooms(list, undefined)).toBe(list);
	});
});

describe('breakout rows keep their voice parent for reorders', () => {
	test('breakout-rooms-created sets parentId to the voice parent', () => {
		const voice = { id: 'V', name: 'voice-V', type: 'voice' } as Channel;
		const out = upsertBreakoutRooms([voice], {
			parentChannelId: 'V',
			rooms: [{ id: 'br1', name: 'V 1', breakoutIndex: 1 }]
		});
		const br1 = out.find((c) => c.id === 'br1')!;
		// Without this a root reorder sends parentId: null for the breakout:
		// the server refuses a moderator's batch and detaches it for an admin.
		expect(br1.parentId).toBe('V');
		expect(br1.parentChannelId).toBe('V');
		const batch = sharedReorderBatch(
			out.map((channel, index) => ({ id: channel.id, position: index, parentId: channel.parentId ?? null })),
			out
		);
		expect(batch.find((order) => order.id === 'br1')?.parentId).toBe('V');
	});

	test('room-level parentChannelId wins and is mirrored into parentId', () => {
		const out = upsertBreakoutRooms([], {
			parentChannelId: 'V',
			rooms: [{ id: 'br2', parentChannelId: 'W' }]
		});
		expect(out[0].parentId).toBe('W');
		expect(out[0].parentChannelId).toBe('W');
	});
});
