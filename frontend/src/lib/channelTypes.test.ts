import { expect, test } from 'bun:test';
import { landingRoom } from './channelTypes';
import type { Channel } from './socket-types';

const room = (id: string, type: string, position = 0, name = id) => ({ id, name, type, position }) as Channel;

test('a new device lands in a room to talk in, never first in a voice room, folder or private chat', () => {
	const lounge = room('ch_1', 'voice', 0), folder = room('ch_2', 'category', 1), dm = room('dm-1', 'dm'), wiki = room('ch_3', 'wiki', 2);
	expect(landingRoom([lounge, folder, dm, wiki, room('ch_9', 'text', 5), room('ch_8', 'announcement', 4)])).toBe('ch_8');
	expect(landingRoom([lounge, room('ch_4', 'text', 1), room('ch_5', 'text', 9, 'general'), room('ch_6', 'voice', 0, 'general')])).toBe('ch_5');
	expect(landingRoom([lounge, room('general', 'text', 9), room('ch_4', 'text', 1)])).toBe('general');
	expect(landingRoom([dm, folder, lounge])).toBe('ch_1');
	expect(landingRoom([dm])).toBe('dm-1');
	expect(landingRoom([])).toBe('');
});
