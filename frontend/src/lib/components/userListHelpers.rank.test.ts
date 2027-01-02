import { describe, expect, mock, test } from 'bun:test';
import type { User } from '$lib/socket';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import th from '../i18n/locales/th.json';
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

	test('a guest is sent away by those who may ban, and nobody offers a ban the server refuses', () => {
		const guest = { ...user(9, 'guest'), isRegistered: false } as User;
		for (const viewer of [user(1, 'owner'), user(2, 'admin')]) {
			expect(menu(viewer, guest)).toContain('send-away');
			expect(menu(viewer, guest)).not.toContain('ban-user');
			expect(menu(viewer, user(4, 'member'))).not.toContain('send-away');
		}
		for (const viewer of [user(5, 'mod'), user(4, 'member')]) expect(menu(viewer, guest)).not.toContain('send-away');
		expect(menu(user(1, 'owner'), guest).some((id) => id.startsWith('make-role:'))).toBe(false);
	});

	test('a refused emoji delete is shown, not silent', () => {
		expect(SURFACED_SOCKET_ERRORS).toContain('delete-emoji-error');
	});
});

// The owner's "Admins can act on other admins" switch: an admin may move another admin down
// to a role below admin, never make an admin, and never ban or unban an admin.
const peerMenu = (viewer: User, target: User, banned: boolean, adminsOnAdmins?: boolean) =>
	buildUserMenuItems({
		contextMenuUser: target,
		currentUser: viewer,
		rolePriority: buildRolePriority([]),
		localNicknamesEnabled: false,
		hasLocalNickname: false,
		socket: null,
		bannedUserIds: banned ? new Set([target.dbUserId as number]) : null,
		roleDefinitions: null,
		adminsOnAdmins
	}).map((item) => item.id);

describe('member menu with the admins-on-admins switch', () => {
	test('with the switch on, an admin may demote another admin but not ban or unban them', () => {
		for (const banned of [false, true]) {
			const ids = peerMenu(user(2, 'admin'), user(3, 'admin'), banned, true);
			expect(ids).toContain('make-role:mod');
			expect(ids).toContain('reset-member');
			expect(ids.some((id) => id.endsWith(':admin'))).toBe(false);
			expect(ids).not.toContain('ban-user');
			expect(ids).not.toContain('unban-user');
		}
	});

	test('the switch never reaches the owner, oneself, or a moderator acting on anyone above', () => {
		expect(peerMenu(user(2, 'admin'), user(1, 'owner'), false, true).some((id) => id.startsWith('make-role:') || id === 'reset-member')).toBe(false);
		expect(peerMenu(user(2, 'admin'), user(2, 'admin'), false, true).some((id) => id.startsWith('make-role:') || id === 'reset-member')).toBe(false);
		expect(peerMenu(user(5, 'mod'), user(6, 'mod'), false, true).some((id) => id.startsWith('make-role:') || id === 'reset-member')).toBe(false);
		expect(peerMenu(user(5, 'mod'), user(3, 'admin'), false, true).some((id) => id.startsWith('make-role:') || id === 'reset-member')).toBe(false);
	});

	test('with the switch off or unknown, the menu is exactly as before', () => {
		const pairs: Array<[User, User]> = [
			[user(2, 'admin'), user(3, 'admin')],
			[user(2, 'admin'), user(4, 'member')],
			[user(1, 'owner'), user(3, 'admin')],
			[user(5, 'mod'), user(4, 'member')]
		];
		for (const [viewer, target] of pairs) {
			for (const banned of [false, true]) {
				const before = menu(viewer, target, banned);
				expect(peerMenu(viewer, target, banned, false)).toEqual(before);
				expect(peerMenu(viewer, target, banned, undefined)).toEqual(before);
			}
		}
	});

	test('the owner keeps every action on an admin with the switch on', () => {
		const ids = peerMenu(user(1, 'owner'), user(3, 'admin'), false, true);
		expect(ids).toContain('remove-role:admin');
		expect(ids).toContain('ban-user');
		expect(peerMenu(user(1, 'owner'), user(3, 'admin'), true, true)).toContain('unban-user');
	});
});

// The server refuses a moderator or admin role for a bot; the menu does not offer one.
const bot = (dbUserId: number, roles: string[] = ['member']): User =>
	({ id: `user-${dbUserId}`, dbUserId, username: `bot${dbUserId}`, highestRole: roles[0], roles, isRegistered: true, isBot: true }) as unknown as User;

const menuWithDefs = (viewer: User, target: User, roleDefinitions: Array<{ roleName: string; displayName: string; priority: number; capabilities?: string[] }> | null) =>
	buildUserMenuItems({
		contextMenuUser: target,
		currentUser: viewer,
		rolePriority: buildRolePriority([]),
		localNicknamesEnabled: false,
		hasLocalNickname: false,
		socket: null,
		bannedUserIds: null,
		roleDefinitions
	}).map((item) => item.id);

describe('member menu for a bot', () => {
	test('the owner is offered no moderator or admin role for a bot', () => {
		const ids = menu(user(1, 'owner'), bot(7));
		expect(ids).not.toContain('make-role:mod');
		expect(ids).not.toContain('make-role:admin');
		expect(ids).toContain('make-role:developer');
	});

	test('the owner still makes a non-bot member a moderator or admin', () => {
		const ids = menu(user(1, 'owner'), user(4, 'member'));
		expect(ids).toContain('make-role:mod');
		expect(ids).toContain('make-role:admin');
	});

	// The server reports a bot only as member/developer/artist (effective_user_role),
	// so these are the role states a real menu can see for a bot.
	test('a developer bot can have that role removed or be reset to member', () => {
		const ids = menu(user(1, 'owner'), bot(7, ['developer']));
		expect(ids).toContain('remove-role:developer');
		expect(ids).toContain('reset-member');
		expect(ids).not.toContain('make-role:mod');
		expect(ids).not.toContain('make-role:admin');
	});

	test('a bot reported as member is offered no staff removal', () => {
		const ids = menu(user(1, 'owner'), bot(7));
		expect(ids).not.toContain('remove-role:mod');
		expect(ids).not.toContain('reset-member');
	});

	test('a bot keeps the Lore roles from the catalog', () => {
		const defs = [
			{ roleName: 'developer', displayName: 'Developer', priority: 60, capabilities: ['lore.write'] },
			{ roleName: 'mod', displayName: 'Moderator', priority: 70 }
		];
		const ids = menuWithDefs(user(1, 'owner'), bot(7), defs);
		expect(ids).toContain('make-role:developer');
		expect(ids).not.toContain('make-role:mod');
	});
});

describe('the member menu speaks the language of the app', () => {
	const rows = (viewer: User, target: User, over: Partial<Parameters<typeof buildUserMenuItems>[0]> = {}) =>
		buildUserMenuItems({
			contextMenuUser: target, currentUser: viewer, rolePriority: buildRolePriority([]), localNicknamesEnabled: true,
			hasLocalNickname: true, socket: null, friendsAvailable: true, friendsReady: true, paymentsWork: true, ...over
		});
	const owner = user(1, 'owner'), member = user(4, 'member');
	const menus = {
		'oneself': rows(owner, owner),
		'a member': rows(owner, member),
		'a friend': rows(owner, member, { friendRelation: { kind: 'friend' } as never }),
		'somebody who asked': rows(owner, member, { friendRelation: { kind: 'incoming' } as never }),
		'somebody I asked': rows(owner, member, { friendRelation: { kind: 'outgoing' } as never }),
		'friends still loading': rows(owner, member, { friendsReady: false }),
		'a banned member': rows(owner, member, { bannedUserIds: new Set([4]) }),
		'a moderator': rows(owner, user(3, 'mod'))
	};
	const words = (locale: object, key = '') => key.split('.').reduce((node: any, part) => node?.[part], locale);

	for (const [who, items] of Object.entries(menus)) {
		test(`every row for ${who} exists in all three languages`, () => {
			const labels = items.filter((item) => item.type !== 'separator').map((item) => item.label);
			expect(labels.length).toBeGreaterThan(3);
			for (const [name, locale] of Object.entries({ en, es, th })) {
				const missing = labels.filter((label) => typeof words(locale, label) !== 'string');
				expect({ name, missing }).toEqual({ name, missing: [] });
			}
		});
	}

	test('a role keeps the name the community gave it', () => {
		const gardener = { roleName: 'gardener', displayName: 'Gardener', priority: 30, capabilities: ['lore.write'] };
		const make = rows(owner, member, { roleDefinitions: [gardener] }).find((item) => item.id === 'make-role:gardener');
		expect(make).toMatchObject({ label: 'ulist.menu_make_role', labelValues: { name: 'Gardener' } });
		const remove = rows(owner, { ...member, roles: ['member', 'gardener'] } as User, { roleDefinitions: [gardener] }).find((item) => item.id === 'remove-role:gardener');
		expect(remove).toMatchObject({ label: 'common.remove_named', labelValues: { name: 'Gardener' } });
	});
});
