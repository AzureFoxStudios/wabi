import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
// Import the derived store first. It must not initialize sockets, auth, calling
// or the command barrel just to read an empty user index (browser TDZ regression).
import { getDMOtherUser, getUserByMessageAuthor, getUserByUsername, userLookup } from './userLookupStore';
import { serverMembers, users } from './presenceIdentity';

test('identity lookup binds to leaf state without the socket/command graph', () => {
  const original = get(users);
  try {
    users.set([{ id: 'user-7', dbUserId: 7, username: 'Member' } as any]);
    expect(get(userLookup).byDbId.get(7)?.username).toBe('Member');
    users.set([]);
    expect(get(userLookup).byDbId.size).toBe(0);
  } finally { users.set(original); }
});

const everybody = (online: object[], members: object[]) => { users.set(online as any); serverMembers.set(members as any); return get(userLookup); };

test('somebody who is not online is known too', () => {
  try {
    const lookup = everybody([], [{ id: 'user-7', dbUserId: 7, username: 'Member', color: '#aa3366', status: 'offline' }]);
    expect(lookup.byDbId.get(7)?.color).toBe('#aa3366');
    expect(getUserByUsername('member', lookup)?.dbUserId).toBe(7);
    expect(getUserByMessageAuthor({ userId: 'user-7', user: 'An older name' }, lookup)?.username).toBe('Member');
    // A person this account shares no room with, or an AI that was disconnected: at least the name.
    const bare = everybody([], [{ id: 'user-8', dbUserId: 8, username: 'Helper', color: '', status: 'offline', nameOnly: true }]);
    expect(getDMOtherUser({ id: 'dm', name: 'DM', type: 'dm', createdAt: 1, members: ['user-1', 'user-8'] } as any, { id: 'user-1', dbUserId: 1 } as any, bare)?.username).toBe('Helper');
  } finally { everybody([], []); }
});

test('of somebody who is online the live row counts, whatever id it came with', () => {
  try {
    const member = { id: 'user-7', dbUserId: 7, username: 'Member', color: '#aa3366', status: 'offline' };
    const dm = { id: 'dm', name: 'DM', type: 'dm', createdAt: 1, members: ['user-1', 'user-7'] } as any;
    const me = { id: 'user-1', dbUserId: 1, username: 'me' } as any;
    for (const id of ['user-7', 'a-connection']) {
      const lookup = everybody([{ ...member, id, color: '#3366aa', status: 'active' }], [member]);
      expect(getUserByUsername('Member', lookup)?.color).toBe('#3366aa');
      expect(getDMOtherUser(dm, me, lookup)?.status).toBe('active');
    }
  } finally { everybody([], []); }
});
