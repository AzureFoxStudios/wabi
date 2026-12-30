import { describe, expect, mock, test } from 'bun:test';
import { addMessages, init } from 'svelte-i18n';
import type { User } from './socket';
import { callRefusalKey, dmRefusalKey, isGuestAccount } from './guestAccount';
import en from './i18n/locales/en.json';
import { NoMediaHereError } from './noMediaHere';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });

mock.module('$lib/peopleTracker', () => ({
	isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {}
}));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: () => '' }));
mock.module('$lib/calling', () => ({ startCall: () => {} }));
const { buildRolePriority, buildUserMenuItems } = await import('./components/userListHelpers');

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
	});

	test('a refused group call says why, not "check your microphone"', () => {
		expect(callRefusalKey(new Error('Guests cannot call people'))).toBe('dm_hub.refused_guest_call');
		expect(callRefusalKey(new Error('Permission denied'))).toBeNull();
		expect(callRefusalKey(null)).toBeNull();
	});

	test('a group call without a microphone on this page says that', () => {
		expect(callRefusalKey(new NoMediaHereError())).toBe('calls.no_mic_http');
	});

	test('a refusal is explained; a failure still says to try again', () => {
		expect(dmRefusalKey('Guests cannot create DMs')).toBe('dm_hub.refused_guest');
		expect(dmRefusalKey('Target must be an active registered user')).toBe('dm_hub.refused_target');
		expect(dmRefusalKey('This chat is still being cleared. Try again in a moment.')).toBe('dm_hub.still_clearing');
		expect(dmRefusalKey('Failed to create DM')).toBeNull();
		expect(dmRefusalKey('Timed out starting DM')).toBeNull();
	});
});
