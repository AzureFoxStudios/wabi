/** Who the pages about calls name for a direct or group call. */
import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { activeCalls, isMuted } from './callingStateStores';
import { peopleInCall } from './callPeople';
import { currentUser, serverMembers } from './presenceIdentity';

const names = (kind: 'direct' | 'group', participants: { userId: string; username: string }[]) => get(peopleInCall)({ kind, participants }).map((one) => one.username);
const bob = { userId: 'user-2', username: 'Bob' };

test('this person and everybody the call knows, with their pictures', () => {
	currentUser.set({ id: 'user-1', dbUserId: 1, username: 'Ann', profilePicture: '/ann.png' } as never);
	serverMembers.set([{ id: 'socket-of-bob', dbUserId: 2, username: 'Bob', profilePicture: '/bob.png' }] as never);
	isMuted.set(true);
	expect(get(peopleInCall)({ kind: 'direct', participants: [bob] })).toEqual([
		{ userId: 'user-1', username: 'Ann', profilePicture: '/ann.png', isMuted: true, isDeafened: false },
		{ ...bob, profilePicture: '/bob.png' }
	]);
});

test('a group also names somebody only their sound tells of, once; a direct call never names people of another call', () => {
	activeCalls.set([bob, { userId: 'user-3', username: 'Cat' }] as never);
	expect(names('group', [bob])).toEqual(['Ann', 'Bob', 'Cat']);
	expect(names('direct', [bob])).toEqual(['Ann', 'Bob']);
});
