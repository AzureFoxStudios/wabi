import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from './socket';
import { callRefusalKey, dmRefusalKey, isGuestAccount } from './guestAccount';

mock.module('$lib/peopleTracker', () => ({
	isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {}
}));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: () => '' }));
mock.module('$lib/calling', () => ({ startCall: () => {} }));
const { buildRolePriority, buildUserMenuItems } = await import('./components/userListHelpers');

const source = (name: string) => readFileSync(join(import.meta.dir, 'components', name), 'utf8');
const person = (dbUserId: number, highestRole: string) =>
	({ id: `user-${dbUserId}`, dbUserId, username: `u${dbUserId}`, highestRole, roles: [highestRole], isRegistered: highestRole !== 'guest' }) as unknown as User;
const menu = (viewer: User, target: User) =>
	buildUserMenuItems({
		contextMenuUser: target, currentUser: viewer, rolePriority: buildRolePriority([]), localNicknamesEnabled: false,
		hasLocalNickname: false, socket: null, bannedUserIds: null, roleDefinitions: null
	}).map((item) => item.id);

describe('guests and private conversations', () => {
	test('a guest is known by the role the server gives', () => {
		expect(isGuestAccount(person(9, 'guest'))).toBe(true);
		expect(isGuestAccount(person(9, 'member'))).toBe(false);
		expect(isGuestAccount(null)).toBe(false);
	});

	test('the member menu offers a guest no message or call; a member keeps both', () => {
		const guest = menu(person(9, 'guest'), person(4, 'member'));
		for (const id of ['message', 'voice', 'video']) expect(guest).not.toContain(id);
		expect(guest).toContain('profile');
		const member = menu(person(5, 'member'), person(4, 'member'));
		for (const id of ['message', 'voice', 'video']) expect(member).toContain(id);
	});

	test('nobody is offered to write to a guest or ask them for money; ringing them is allowed', () => {
		const items = menu(person(5, 'member'), person(9, 'guest'));
		for (const id of ['message', 'request-payment']) expect(items).not.toContain(id);
		for (const id of ['voice', 'video', 'profile']) expect(items).toContain(id);
		expect(source('UserPopoutActions.svelte')).toContain('{#if !isGuestAccount(user)}');
	});

	test('the conversation screens and the profile card hide the ways to start one', () => {
		expect(source('DmHub.svelte')).toContain('{#if !viewerIsGuest}');
		expect(source('DMTab.svelte')).toContain('{#if !viewerIsGuest}');
		expect(source('UserPopoutActions.svelte')).toContain('{#if !viewerIsGuest}');
	});

	test('no screen offers a guest to ring a person; a group call stays, because a guest may join one', () => {
		expect(source('chat/ChatHeader.svelte').match(/isDM && peer && mayRing/g)?.length).toBe(2);
		expect(source('DMTab.svelte')).toContain("channel.type === 'dm' && other && !viewerIsGuest");
		expect(source('DmConversationView.svelte')).toContain("(isGroup ? channel?.type === 'group' : Boolean(otherUser) && !isGuestAccount($currentUser))");
	});

	test('a refused group call says why, not "check your microphone"', () => {
		expect(callRefusalKey(new Error('Guests cannot call people'))).toBe('dm_hub.refused_guest_call');
		expect(callRefusalKey(new Error('Permission denied'))).toBeNull();
		expect(callRefusalKey(null)).toBeNull();
		for (const name of ['DMTab.svelte', 'DmConversationView.svelte']) expect(source(name)).toContain('callRefusalKey(error)');
	});

	test('a refusal is explained; a failure still says to try again', () => {
		expect(dmRefusalKey('Guests cannot create DMs')).toBe('dm_hub.refused_guest');
		expect(dmRefusalKey('Target must be an active registered user')).toBe('dm_hub.refused_target');
		expect(dmRefusalKey('This chat is still being cleared. Try again in a moment.')).toBe('dm_hub.still_clearing');
		expect(dmRefusalKey('Failed to create DM')).toBeNull();
		expect(dmRefusalKey('Timed out starting DM')).toBeNull();
		for (const name of ['DmHub.svelte', 'DMTab.svelte', 'UserPopoutImpl.svelte', 'UserListTabImpl.svelte', 'CreateDMModal.svelte', 'AdminWorkspace.svelte']) expect(source(name)).toContain('dmRefusalKey(');
	});
});
