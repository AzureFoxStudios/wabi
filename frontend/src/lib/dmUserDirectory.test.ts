import { describe, expect, test } from 'bun:test';
import { buildDmDirectoryUsers, findDmDirectoryUserByUsername } from './dmUserDirectory';
import type { User } from './socket-types';

const user = (id: number, username: string, extra: Partial<User> = {}): User => ({
	id: 'user-' + id, dbUserId: id, username, color: '', status: 'active', ...extra
});

describe('directory suggestions', () => {
	test('hides name-only entries from every presence source even if a stale online copy exists', () => {
		const directory = {
			onlineUsers: [user(1, 'Ada'), user(2, 'Bea'), user(4, 'Dara', { nameOnly: true })],
			serverMembers: [user(2, 'Bea', { nameOnly: true }), user(3, 'Cal')],
			currentUser: user(1, 'Ada')
		};
		expect(buildDmDirectoryUsers(directory).map(person => person.username)).toEqual(['Cal']);
		expect(findDmDirectoryUserByUsername({ ...directory, username: '@Bea' })).toBeNull();
	});

	test('matches exact handles, then prefixes and substrings, breaking ties by presence', () => {
		const directory = {
			onlineUsers: [user(1, 'Mimi'), user(2, 'Amy'), user(3, 'Emil')],
			serverMembers: [user(1, 'Mimi'), user(4, 'Mira'), user(5, 'Mikaela', { handle: 'mi' })],
			currentUser: null
		};
		expect(buildDmDirectoryUsers({ ...directory, searchQuery: ' @Mi ' }).map(person => person.username))
			.toEqual(['Mikaela', 'Mimi', 'Mira', 'Emil']);
		expect(buildDmDirectoryUsers(directory).map(person => person.username))
			.toEqual(['Amy', 'Emil', 'Mimi', 'Mikaela', 'Mira']);
	});
});
