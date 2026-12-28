import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from './socket-types';
import { endMember, hideMembers, listedMembers, mergeVisibleMembers, nameMembers, onlineSubset } from './guestMemberVisibility';

const person = (dbUserId: number, status: string, extra: Partial<User> = {}) =>
	({ id: `user-${dbUserId}`, dbUserId, username: `u${dbUserId}`, color: '#123456', status, ...extra }) as User;
const source = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

describe('an account that ended', () => {
	const ai = { id: 'user-5', dbUserId: 5, username: 'claude', color: '', status: 'active', isBot: true } as User;
	const guest = { id: 'user-6', dbUserId: 6, username: 'visitor', color: '', status: 'active' } as User;

	test('leaves an AI as a name, so that its messages keep their mark, and nothing of a guest', () => {
		const after = endMember(endMember([ai, guest], 5), 6);
		expect(after).toEqual([{ ...ai, status: 'offline', nameOnly: true }]);
		expect(listedMembers(after)).toEqual([]);
	});
	test('says of an old author that it is a bot, also to a guest', () => {
		const [named] = nameMembers([], { people: [{ dbUserId: 5, username: 'claude', isBot: true }] });
		expect(named).toMatchObject({ nameOnly: true, isBot: true });
	});
});

describe('people a guest starts or stops sharing a room with', () => {
	test('new people are added and known ones are renewed, never doubled', () => {
		const once = mergeVisibleMembers([person(1, 'offline', { username: 'old' })], { members: [person(2, 'offline'), person(1, 'active')] });
		expect(once.map((user) => [user.id, user.status, user.username])).toEqual([['user-1', 'active', 'u1'], ['user-2', 'offline', 'u2']]);
		expect(mergeVisibleMembers(once, { members: [person(1, 'active')] })).toHaveLength(2);
		expect(onlineSubset({ members: [person(2, 'offline'), person(1, 'busy')] }).map((user) => user.id)).toEqual(['user-1']);
	});

	test('somebody hidden goes offline and off the list, but keeps the name for old messages', () => {
		const users = [person(1, 'active'), person(3, 'active')];
		const next = hideMembers(users, [person(1, 'active'), person(3, 'active')], { dbUserIds: [1] });
		expect(next.users.map((user) => user.id)).toEqual(['user-3']);
		expect(next.serverMembers[0]).toMatchObject({ username: 'u1', status: 'offline', nameOnly: true });
		expect(listedMembers(next.serverMembers).map((user) => user.id)).toEqual(['user-3']);
	});

	test('a bare name is known, but not listed, and never replaces what is known already', () => {
		const next = nameMembers([person(1, 'active')], { people: [{ dbUserId: 7, username: 'Staff' }, { dbUserId: 1, username: 'x' }] });
		expect(next[0]).toEqual(person(1, 'active'));
		expect(next[1]).toMatchObject({ id: 'user-7', dbUserId: 7, username: 'Staff', status: 'offline', nameOnly: true });
		expect(listedMembers(next)).toHaveLength(1);
		// Shared later: a full entry, listed again.
		expect(listedMembers(mergeVisibleMembers(next, { members: [person(7, 'active')] }))).toHaveLength(2);
	});

	test('names a guest was given are carried over a reconnect, and a person who is listed again wins', () => {
		const before = nameMembers([person(1, 'active')], { people: [{ dbUserId: 7, username: 'Staff' }, { dbUserId: 8, username: 'Back' }] });
		const fresh = [person(1, 'active'), person(8, 'active')];
		const after = nameMembers(fresh, { people: before.filter((user) => user.nameOnly) });
		expect(after.map((user) => [user.dbUserId, Boolean(user.nameOnly)])).toEqual([[1, false], [8, false], [7, true]]);
		expect(source('socketConnectionCore.ts')).toContain('nameMembers(current, { people: named })');
	});

	test('a damaged message changes nothing', () => {
		const users = [person(1, 'active')];
		for (const payload of [null, 'x', {}, { members: 5 }, { members: [{}, null, { username: 'no id' }] }, { dbUserIds: 'all' }, { people: [{ dbUserId: 'x' }, null] }]) {
			expect(mergeVisibleMembers(users, payload)).toBe(users);
			expect(nameMembers(users, payload)).toBe(users);
			expect(hideMembers(users, users, payload)).toEqual({ users, serverMembers: users });
			expect(onlineSubset(payload)).toEqual([]);
		}
	});

	test('a member who never gets such a message keeps the very same list', () => {
		const members = [person(1, 'active'), person(2, 'offline')];
		expect(listedMembers(members)).toBe(members);
	});

	test('the live connection and the People panel use them', () => {
		const core = source('socketConnectionCore.ts');
		for (const event of ['members-visible', 'members-hidden', 'people-named']) expect(core).toContain(`on('${event}'`);
		expect(source('components/UserListTabImpl.svelte')).toContain('members: listedMembers($serverMembers)');
		expect(source('components/JumpPalette.svelte')).toContain('...listedMembers($serverMembers)]');
		expect(source('components/chat/ChatComposer.svelte')).toContain('mentionDirectory(listedMembers($serverMembers');
	});
});
