import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { serverMembers, users } from '$lib/presenceIdentity';
import type { User } from '$lib/socket-types';
import { getUserByUsername, userLookup } from '$lib/userLookupStore';
import { authorOf } from './streamPeople';

const person = (dbUserId: number, username: string, more: object = {}) => ({ id: `user-${dbUserId}`, dbUserId, username, ...more }) as User;
afterEach(() => { serverMembers.set([]); users.set([]); });

test('somebody who closed the app is still who wrote it, and a mention finds them', () => {
	serverMembers.set([person(2, 'Iris', { handle: 'iris_k', color: '#446688', status: 'offline' })]);
	for (const userId of ['user-2', '2']) expect(authorOf({ userId, user: 'Iris' }, get(userLookup))?.color).toBe('#446688');
	for (const name of ['iris', 'iris_k']) expect(getUserByUsername(name, get(userLookup))?.dbUserId).toBe(2);
});

test('of somebody who is here the live row counts', () => {
	serverMembers.set([person(1, 'ronin', { status: 'offline' })]);
	users.set([person(1, 'ronin', { id: 'connection-1', status: 'active' })]);
	for (const userId of ['user-1', '1', 'connection-1']) expect(authorOf({ userId, user: 'ronin' }, get(userLookup))?.status as string).toBe('active');
});

test('an account that is gone is nobody, not whoever has its name now', () => {
	serverMembers.set([person(9, 'sam')]);
	for (const userId of ['user-4', '4']) expect(authorOf({ userId, user: 'sam' }, get(userLookup))).toBeUndefined();
	// No account in it: a row from an old connection still finds its writer by name.
	expect(authorOf({ userId: 'connection-7', user: 'sam' }, get(userLookup))?.dbUserId).toBe(9);
});
