import { expect, test } from 'bun:test';
import { resolveDmOtherUser, sortConversations } from './dmConversations';
import type { Channel, Message, User } from './socket-types';

const self = { id: 'session-self', dbUserId: 1, username: 'self' } as User;
const other = { id: 'user-2', dbUserId: 2, username: 'Offline member' } as User;
test('DM identity uses authoritative member summaries before the directory is loaded', () => {
  const channel = { id: 'dm-1-2', type: 'dm', members: ['user-1', 'user-2'], memberUsers: [self, other] } as Channel;
  expect(resolveDmOtherUser(channel, self)?.username).toBe('Offline member');
  expect(resolveDmOtherUser({ ...channel, members: ['session-self', '2'] }, self)?.dbUserId).toBe(2);
});
test('missing DM participants remain unresolved, never inferred from message authors', () => {
  const channel = { id: 'dm-orphan', type: 'dm', members: ['user-1'] } as Channel;
  expect(resolveDmOtherUser(channel, self)).toBeNull();
});

test('both lists put pinned conversations first, then the newest', () => {
  const rooms = ['a', 'b', 'c'].map((id) => ({ id, type: 'group', name: id }) as Channel);
  const said = (timestamp: number, id = 'msg_1') => [{ id, timestamp } as Message];
  const messages = { a: said(30), b: said(20), c: said(10) };
  const order = (pinned: string[], list = rooms, all: Record<string, Message[]> = messages) =>
    sortConversations(list, new Set(pinned), all, self, [], [{ ...other, username: 'Bea' }]).map((room) => room.id);
  expect(order([])).toEqual(['a', 'b', 'c']);
  expect(order(['c'])).toEqual(['c', 'a', 'b']);
  expect(order(['b', 'c'])).toEqual(['b', 'c', 'a']);
  // A pin of a conversation that is not in the list (another server's) changes nothing.
  expect(order(['elsewhere'])).toEqual(['a', 'b', 'c']);
  // A message that was refused moves nothing up.
  expect(order([], rooms, { ...messages, c: [...said(10), { id: 'optimistic:x', timestamp: 40, deliveryState: 'failed' } as Message] })).toEqual(['a', 'b', 'c']);
  // The same millisecond: the later message number. Nothing said yet: by name.
  expect(order([], rooms, { a: said(30, 'msg_9'), b: said(30, 'msg_a') })).toEqual(['b', 'a', 'c']);
  const bea = { id: 'dm-bea', name: 'dm-bea', type: 'dm', members: ['user-1', 'user-2'] } as Channel;
  expect(order([], [...rooms, bea].reverse(), {})).toEqual(['a', 'b', 'dm-bea', 'c']);
  expect(rooms.map((room) => room.id)).toEqual(['a', 'b', 'c']);
});
