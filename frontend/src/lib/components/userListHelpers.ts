import { isGuestAccount } from '$lib/guestAccount';
import type { User } from '$lib/socket';
import type { ContextMenuItem } from '$lib/context-menu/types';
import { isTrackedPersonStatusAlertsEnabled, rememberPeople, toggleTrackedPersonStatusAlerts } from '$lib/peopleTracker';
import { queueConversationPaymentLaunch } from '$lib/payments/paymentLaunch';
import { getUserIdentityKey } from '$lib/localNicknames';
import { startCall } from '$lib/calling';
import { canFriendUser, type FriendshipRelation } from '$lib/friendshipRelation';
import { peerAdminsAllowed } from '$lib/voiceModerationRank';
import { assignRolePayload, roleCommandError } from '$lib/serverRoleCommands';

const fallbackRolePriority: Record<string, number> = {
	owner: 100, admin: 90, mod: 70, member: 10, guest: 0
};

const fallbackRoleLabels: Record<string, string> = {
	owner: 'Owner', admin: 'Admin', developer: 'Developer', artist: 'Artist',
	mod: 'Moderator', member: 'Member', guest: 'Guest'
};

export function buildRolePriority(roleDefinitions: Array<{ roleName: string; priority: number }>): Record<string, number> {
	const map: Record<string, number> = { ...fallbackRolePriority };
	for (const role of roleDefinitions) {
		map[role.roleName] = role.priority;
	}
	return map;
}

export function buildRoleLabelMap(roleDefinitions: Array<{ roleName: string; displayName: string }>): Record<string, string> {
	const map: Record<string, string> = { ...fallbackRoleLabels };
	for (const role of roleDefinitions) {
		map[role.roleName] = role.displayName;
	}
	return map;
}

export function getRoleLabel(role: string, roleLabelMap: Record<string, string>): string {
	return roleLabelMap[role] || role;
}

export function isCurrentUserEntry(user: User, currentUser: User | null): boolean {
	if (!currentUser) return false;
	if (user.id === currentUser.id) return true;
	if (user.dbUserId && currentUser.dbUserId && user.dbUserId === currentUser.dbUserId) return true;
	return false;
}

function toStatusPriority(status: User['status']): number {
	if (status === 'active') return 0;
	if (status === 'away') return 1;
	if (status === 'busy') return 2;
	return 3;
}

export function sortUsersList(
	input: User[],
	sortMode: 'role' | 'name' | 'status',
	rolePriority: Record<string, number>,
	betterFriendListEnabled: boolean
): User[] {
	const sorted = [...input];
	if (!betterFriendListEnabled || sortMode === 'role') {
		sorted.sort((a, b) => {
			const priorityDelta = (rolePriority[b.highestRole || 'member'] || 0) - (rolePriority[a.highestRole || 'member'] || 0);
			if (priorityDelta !== 0) return priorityDelta;
			return a.username.localeCompare(b.username);
		});
		return sorted;
	}
	if (sortMode === 'name') {
		sorted.sort((a, b) => a.username.localeCompare(b.username));
		return sorted;
	}
	if (sortMode === 'status') {
		sorted.sort((a, b) => {
			const statusDelta = toStatusPriority(a.status) - toStatusPriority(b.status);
			if (statusDelta !== 0) return statusDelta;
			return a.username.localeCompare(b.username);
		});
		return sorted;
	}
	return sorted;
}

export function matchesSearch(user: User, query: string, betterFriendListEnabled: boolean, getDisplayName: (user: User) => string): boolean {
	if (!betterFriendListEnabled) return true;
	const normalized = query.trim().toLowerCase();
	if (!normalized) return true;
	const username = user.username.toLowerCase();
	const displayName = getDisplayName(user).toLowerCase();
	const handle = (user.handle || '').toLowerCase();
	return username.includes(normalized) || displayName.includes(normalized) || handle.includes(normalized);
}

export function matchesPresenceFilter(user: User, filter: 'all' | 'active' | 'away' | 'busy' | 'offline', offline: boolean, betterFriendListEnabled: boolean): boolean {
	if (!betterFriendListEnabled) return true;
	if (filter === 'all') return true;
	if (filter === 'offline') return offline;
	if (offline) return false;
	return user.status === filter;
}

export interface BuildMenuContext {
	contextMenuUser: User | null;
	currentUser: User | null;
	friendRelation?: FriendshipRelation;
	friendsAvailable?: boolean;
	friendsReady?: boolean;
	friendActionBusy?: boolean;
	rolePriority: Record<string, number>;
	localNicknamesEnabled: boolean;
	hasLocalNickname: boolean;
	socket: unknown;
	bannedUserIds?: Set<number> | null;
	/** Whether this account can ask for money on this server. Unknown counts as no. */
	paymentsWork?: boolean;
	/** Live role catalog (role-definitions-updated). Drives the role menu. */
	roleDefinitions?: Array<{
		roleName: string;
		displayName: string;
		priority: number;
		capabilities?: string[];
	}> | null;
	/**
	 * The owner's "Admins can act on other admins" switch (staffPeerActions). When on, an admin
	 * may move another admin down to a role below admin; bans stay the owner's. Default off.
	 */
	adminsOnAdmins?: boolean;
}

/** `label` is a key of the language files; `labelValues` goes into it (a role keeps the name it was given). */
export type UserMenuItem = ContextMenuItem & { labelValues?: Record<string, string> };

import { selectAssignableRoles } from './roleCatalog';
export { selectAssignableRoles, selectLoreRoles, type AssignableRoleEntry } from './roleCatalog';

/** Role names (roleName) the target currently holds — highestRole + roles. */
export function getTargetRoleNames(user: User): Set<string> {
	const names = new Set<string>();
	if (user.highestRole) names.add(user.highestRole);
	for (const role of user.roles || []) {
		if (typeof role === 'string' && role) names.add(role);
	}
	return names;
}

interface LiveRoleSocket {
	connected: boolean;
	on(event: string, listener: (payload: any) => void): unknown;
	off(event: string, listener: (payload: any) => void): unknown;
	emit(event: string, payload: unknown): unknown;
}

function toNumericDbUserId(userId: string | number | null | undefined): number | null {
	if (typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0) return userId;
	const match = String(userId ?? '').match(/^(?:user-)?(\d+)$/);
	return match ? Number(match[1]) : null;
}

/**
 * The existing assign-role flow, minus the stale built-in-only whitelist, so
 * user-defined role ids assign exactly like admin/mod/artist/developer.
 * Correlates `assign-role-success` / `assign-role-error` by requestId.
 * Removing a role = assigning `member` (the server reverts to Member).
 */
export function requestLiveRoleChange(
	socket: LiveRoleSocket | null | undefined,
	userId: string | number | null | undefined,
	roleName: string,
	options?: { timeoutMs?: number; stepupToken?: string }
): Promise<void> {
	const sock: LiveRoleSocket | null | undefined = socket;
	if (!sock?.connected) return Promise.reject(new Error('Reconnect before changing roles.'));
	const targetUserId = toNumericDbUserId(userId);
	if (!targetUserId || !roleName.trim()) {
		return Promise.reject(new Error('Choose a registered member.'));
	}
	const requestId = crypto.randomUUID();
	return new Promise<void>((resolve, reject) => {
		let done = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (error?: Error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			sock.off('assign-role-success', onSuccess);
			sock.off('assign-role-error', onError);
			sock.off('disconnect', onDisconnect);
			if (error) reject(error);
			else resolve();
		};
		const onSuccess = (payload: any) => {
			if (payload?.requestId !== requestId || payload.targetUserId !== targetUserId) return;
			finish();
		};
		const onError = (payload: any) => {
			if (payload?.requestId !== requestId) return;
			finish(roleCommandError(payload));
		};
		const onDisconnect = () => finish(new Error('Connection changed before the role change was confirmed. Check the member’s role after reconnecting.'));
		sock.on('assign-role-success', onSuccess);
		sock.on('assign-role-error', onError);
		sock.on('disconnect', onDisconnect);
		timer = setTimeout(() => finish(new Error('The server did not confirm the role change. Reload the member list before trying again.')), options?.timeoutMs ?? 10_000);
		try {
			sock.emit('assign-role', assignRolePayload(targetUserId, roleName, requestId, options?.stepupToken));
		} catch {
			onDisconnect();
		}
	});
}

export function buildUserMenuItems(ctx: BuildMenuContext): UserMenuItem[] {
	const { contextMenuUser, currentUser, localNicknamesEnabled, hasLocalNickname } = ctx;
	if (!contextMenuUser) return [];

	const isSelf = isCurrentUserEntry(contextMenuUser, currentUser);
	const myRole = currentUser?.highestRole;
	const canManageRoles = myRole === 'owner' || myRole === 'admin';

	// Staff powers need a strictly higher rank: only the owner acts on an admin. With the owner's
	// switch on, another admin may also change an admin's role (never to admin), but not ban them.
	const targetIsAdmin = getTargetRoleNames(contextMenuUser).has('admin');
	const peerDemotion = targetIsAdmin && peerAdminsAllowed(myRole, 'admin', ctx.adminsOnAdmins === true);
	const canManageContextUserRoles = (): boolean => {
		if (!contextMenuUser.dbUserId || contextMenuUser.isRegistered === false || isSelf || !canManageRoles) return false;
		if (myRole !== 'owner' && targetIsAdmin && !peerDemotion) return false;
		return contextMenuUser.highestRole !== 'owner';
	};

	const items: UserMenuItem[] = [
		{
			id: 'profile',
			label: isSelf ? 'ulist.menu_view_my_profile' : 'ulist.menu_view_profile',
			icon: 'user',
			onSelect: () => {}
		},
	];
	// The server lets a guest neither start a conversation nor ring a person.
	const viewerIsGuest = isGuestAccount(currentUser);
	// Nor can anyone start a private conversation with a guest, though they can ring one.
	const noConversation = viewerIsGuest || isGuestAccount(contextMenuUser);
	if (isSelf || !noConversation) {
		items.push({
			id: 'message',
			label: isSelf ? 'qsp.open_notes' : 'user.popout.message',
			icon: 'message-circle',
			onSelect: () => {}
		});
	}

	if (!isSelf) {
		if (!viewerIsGuest && ctx.friendsAvailable && canFriendUser(contextMenuUser)) {
			const relation = ctx.friendRelation?.kind || 'none';
			items.push({
				id: 'friend-action',
				label: !ctx.friendsReady ? 'friends.loading'
					: relation === 'friend' ? 'ulist.menu_remove_friend'
					: relation === 'incoming' ? 'ulist.menu_accept_request'
					: relation === 'outgoing' ? 'ulist.menu_cancel_request'
					: 'ulist.menu_add_friend',
				icon: 'user',
				danger: relation === 'friend',
				disabled: !ctx.friendsReady || ctx.friendActionBusy,
				onSelect: () => {}
			});
		}
		items.push(
			// A payment request opens a private conversation, which a guest cannot have.
			...(noConversation || !ctx.paymentsWork ? [] : [
				{ id: 'request-payment', label: 'ulist.menu_request_payment', icon: 'credit-card', disabled: !contextMenuUser?.dbUserId, onSelect: () => {} }
			] satisfies ContextMenuItem[]),
			...(viewerIsGuest ? [] : [
				{ id: 'voice', label: 'ulist.menu_voice_call', icon: 'phone', onSelect: () => {} },
				{ id: 'video', label: 'ulist.menu_video_call', icon: 'video', onSelect: () => {} }
			] satisfies ContextMenuItem[]),
			{
				id: 'track-status',
				label: isTrackedPersonStatusAlertsEnabled(contextMenuUser) ? 'ulist.menu_stop_alerts' : 'ulist.menu_track_alerts',
				icon: 'settings',
				disabled: !contextMenuUser?.dbUserId,
				onSelect: () => { rememberPeople([contextMenuUser]); toggleTrackedPersonStatusAlerts(contextMenuUser); }
			}
		);
	}

	if (localNicknamesEnabled) {
		items.push({ id: 'nickname-set', label: 'ulist.menu_set_nickname', icon: 'settings', onSelect: () => {} });
		if (hasLocalNickname) {
			items.push({ id: 'nickname-clear', label: 'ulist.menu_clear_nickname', icon: 'settings', danger: true, onSelect: () => {} });
		}
	}

	// The server bans accounts that can sign in again. A guest's ends with their visit, and a guest has no role to change.
	if (!isSelf && canManageRoles && contextMenuUser.dbUserId && isGuestAccount(contextMenuUser)) {
		items.push({ id: 'role-divider', type: 'separator' });
		items.push({ id: 'send-away', label: 'send_away.do', icon: 'settings', danger: true, onSelect: () => {} });
	} else if (canManageContextUserRoles() && contextMenuUser) {
		const targetRoles = getTargetRoleNames(contextMenuUser);
		// Live role list: lore roles from the catalog plus mod for moderation.
		// `make-role:<id>` grants, `remove-role:<id>` reverts to member — the
		// host component maps those ids to the assign-role flow.
		// Only the owner makes an administrator.
		const offerable = selectAssignableRoles(ctx.roleDefinitions, ctx.rolePriority)
			.filter((role) => myRole === 'owner' || role.roleName !== 'admin');

		items.push({ id: 'role-divider', type: 'separator' });

		// The server refuses a moderator or admin role for a bot and always reports a bot
		// as member/developer/artist, so staff grants are skipped for bots.
		const staffRoleNames = new Set(['owner', 'admin', 'mod', 'moderator']);
		for (const role of offerable) {
			const hasRole = targetRoles.has(role.roleName);
			if (!hasRole && contextMenuUser.isBot === true && staffRoleNames.has(role.roleName.toLowerCase())) continue;
			items.push({
				id: hasRole ? `remove-role:${role.roleName}` : `make-role:${role.roleName}`,
				label: hasRole ? 'common.remove_named' : 'ulist.menu_make_role',
				labelValues: { name: role.displayName },
				icon: 'settings',
				danger: hasRole,
				onSelect: () => {}
			});
		}

		if (peerDemotion || offerable.some((role) => targetRoles.has(role.roleName))) {
			items.push({ id: 'reset-member', label: 'ulist.menu_reset_member', icon: 'settings', danger: true, onSelect: () => {} });
		}

		const isBanned = typeof contextMenuUser.dbUserId === 'number'
			? ctx.bannedUserIds?.has(contextMenuUser.dbUserId) ?? false
			: false;
		// Banning an admin and lifting an admin's ban stay the owner's, switch or not.
		if (myRole === 'owner' || !targetIsAdmin) {
			if (isBanned) items.push({ id: 'unban-user', label: 'ulist.menu_unban', icon: 'settings', onSelect: () => {} });
			else items.push({ id: 'ban-user', label: 'upop.ban_confirm', icon: 'settings', danger: true, onSelect: () => {} });
		}
	}

	return items;
}

export function queuePayment(user: User): void {
	if (!user.dbUserId) return;
	queueConversationPaymentLaunch({
		surface: 'payment_request',
		targetUserId: user.id,
		targetDbUserId: user.dbUserId
	});
}

/** Rings the person a menu was opened for. They are read before the menu closes, because closing forgets them. */
export async function callMenuPerson(
	menuPerson: () => User | null,
	closeMenu: () => void,
	socket: unknown,
	viewer: User | null,
	video: boolean
): Promise<void> {
	const person = menuPerson();
	closeMenu();
	if (!person || !socket || isCurrentUserEntry(person, viewer)) return;
	await startCall(socket as any, getUserIdentityKey(person), video, { scope: 'dm', displayName: person.username });
}

/** A guest is told why the list is short; everyone else sees every member and needs no line. */
export function peopleScopeNoteKey(viewer: User | null | undefined): string | null {
	return viewer && viewer.isRegistered === false && !viewer.isBot ? 'ulist.guest_scope_note' : null;
}
