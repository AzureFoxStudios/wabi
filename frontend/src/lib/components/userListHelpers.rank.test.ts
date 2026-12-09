import { describe, expect, mock, test } from 'bun:test';
import type { User } from '$lib/socket';
import { SURFACED_SOCKET_ERRORS } from '../surfacedSocketErrors';

// The menu builder is pure; its helpers' imports pull in the app shell.
mock.module('$lib/peopleTracker', () => ({
	isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {}
}));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: () => '' }));
mock.module('$lib/calling', () => ({ startCall: () => {} }));
const { buildRolePriority, buildUserMenuItems } = await import('./userListHelpers');

// Staff powers need a strictly higher rank: only the owner changes an admin's
// role, lifts an admin's ban or makes an admin. The server refuses the rest.
const user = (dbUserId: number, highestRole: string): User =>
	({ id: `user-${dbUserId}`, dbUserId, username: `u${dbUserId}`, highestRole, roles: [highestRole], isRegistered: true }) as unknown as User;

const menu = (viewer: User, target: User, banned = false) =>
	buildUserMenuItems({
		contextMenuUser: target,
		currentUser: viewer,
		rolePriority: buildRolePriority([]),
		localNicknamesEnabled: false,
		hasLocalNickname: false,
		socket: null,
		bannedUserIds: banned ? new Set([target.dbUserId as number]) : null,
		roleDefinitions: null
	}).map((item) => item.id);

describe('member menu follows the rank rule', () => {
	test('a non-owner admin is offered no role change or unban on another admin', () => {
		const ids = menu(user(2, 'admin'), user(3, 'admin'), true);
		expect(ids.some((id) => id.startsWith('make-role:') || id.startsWith('remove-role:'))).toBe(false);
		expect(ids).not.toContain('unban-user');
	});

	test('a non-owner admin cannot make an admin but still manages a member', () => {
		const ids = menu(user(2, 'admin'), user(4, 'member'), true);
		expect(ids).toContain('make-role:mod');
		expect(ids).not.toContain('make-role:admin');
		expect(ids).toContain('unban-user');
	});

	test('the owner keeps every action on an admin', () => {
		const ids = menu(user(1, 'owner'), user(3, 'admin'), true);
		expect(ids).toContain('remove-role:admin');
		expect(ids).toContain('unban-user');
		expect(menu(user(1, 'owner'), user(4, 'member'))).toContain('make-role:admin');
	});

	test('a refused emoji delete is shown, not silent', () => {
		expect(SURFACED_SOCKET_ERRORS).toContain('delete-emoji-error');
	});
});
