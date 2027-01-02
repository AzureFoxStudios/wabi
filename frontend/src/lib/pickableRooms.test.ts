import { expect, test } from 'bun:test';
import { roomName } from './pickableRooms';
import type { Channel, User } from './socket-types';

const me = { id: 'user-1', dbUserId: 1, username: 'mira' } as User;
const kai = { id: 'user-2', dbUserId: 2, username: 'kai' } as User;
const lookup = { bySocketId: new Map(), byDbId: new Map([[2, kai]]) } as never;
const room = (type: string, name = 'soup'): Channel => ({ id: `${type}-1`, type, name } as Channel);

test('a private chat goes by the other person, everything else by its own name', () => {
	expect(roomName({ ...room('dm', 'dm-1-2'), members: ['user-1', 'user-2'] } as Channel, me, lookup)).toBe('kai');
	expect(roomName(room('dm', 'dm-1-9'), me, lookup)).toBe('dm-1-9');
	expect(roomName(room('group', 'Cooks'), me, lookup)).toBe('Cooks');
});
