/**
 * The owner's "Admins can act on other admins" switch (`staff_peer_actions` policy), as the
 * client sees it. The server (`AppState::outranks_or_peer`) stays the authority: this only lets
 * the UI offer the few actions the switch unlocks between two different admins. Off, unknown,
 * unreadable or refused all read as off, so the client keeps the strict rank gating.
 */
import { derived, writable, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { getAdminPolicy } from '$lib/api/admin';

export { peerAdminsAllowed } from './voiceModerationRank';

export type StaffPeerActionsState = {
	adminsOnAdmins: boolean;
	changedBy: number | null;
	changedAt: string | null;
	state: 'loading' | 'ready' | 'error';
};

export type StaffPeerActionsScope = { server: string; accountId: number | null; role: string | null };

export type StaffPeerActionsDeps = {
	scope: Readable<StaffPeerActionsScope>;
	token: (server: string) => string | null;
	load: (server: string, token: string) => Promise<{ config?: unknown } | null | undefined>;
	/** Calls `onChange` when the server says the switch changed; returns the unsubscribe. */
	changes?: (onChange: () => void) => () => void;
};

const OFF: StaffPeerActionsState = { adminsOnAdmins: false, changedBy: null, changedAt: null, state: 'ready' };

/** Reads a stored value; anything but a real boolean `true` is off. */
export function readStaffPeerActions(config: unknown): Omit<StaffPeerActionsState, 'state'> {
	const value = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
	return {
		adminsOnAdmins: value.adminsOnAdmins === true,
		changedBy: typeof value.changedBy === 'number' && Number.isSafeInteger(value.changedBy) ? value.changedBy : null,
		changedAt: typeof value.changedAt === 'string' && value.changedAt ? value.changedAt : null
	};
}

function eligible(scope: StaffPeerActionsScope): boolean {
	return Boolean(scope.server) && scope.accountId != null && (scope.role === 'owner' || scope.role === 'admin');
}

function scopeKey(scope: StaffPeerActionsScope): string {
	return `${scope.server}|${scope.accountId ?? ''}|${scope.role ?? ''}`;
}

export function createStaffPeerActionsStore(deps: StaffPeerActionsDeps) {
	let currentKey = '';
	let currentScope: StaffPeerActionsScope | null = null;
	let request = 0;

	const store = writable<StaffPeerActionsState>({ ...OFF }, () => {
		const stop = deps.scope.subscribe((scope) => {
			const key = scopeKey(scope);
			if (key === currentKey) return;
			currentKey = key;
			currentScope = scope;
			// A server or account switch never keeps the previous answer.
			store.set({ ...OFF, state: eligible(scope) ? 'loading' : 'ready' });
			void load(scope);
		});
		// The owner may change the switch while this client is open: re-read it then.
		const stopChanges = deps.changes?.(() => {
			if (currentScope) void load(currentScope);
		});
		return () => {
			stop();
			stopChanges?.();
			currentKey = '';
			currentScope = null;
			request += 1;
		};
	});

	async function load(scope: StaffPeerActionsScope): Promise<void> {
		const key = scopeKey(scope);
		const ticket = ++request;
		if (!eligible(scope)) {
			store.set({ ...OFF });
			return;
		}
		const token = deps.token(scope.server);
		if (!token) {
			store.set({ ...OFF, state: 'error' });
			return;
		}
		store.update((value) => ({ ...value, state: 'loading' }));
		try {
			const result = await deps.load(scope.server, token);
			if (ticket !== request || key !== currentKey) return;
			store.set({ ...readStaffPeerActions(result?.config), state: 'ready' });
		} catch {
			// A refused (403) or failed read is off: the client keeps the strict gating.
			if (ticket !== request || key !== currentKey) return;
			store.set({ ...OFF, state: 'error' });
		}
	}

	return {
		subscribe: store.subscribe,
		/** Reload the switch for the current server and account (after a save, or on demand). */
		async refresh(): Promise<void> {
			if (currentScope) await load(currentScope);
		}
	};
}

const scope = derived([activeServerUrl, currentUser], ([$server, $user]): StaffPeerActionsScope => ({
	server: $server ?? '',
	accountId: $user?.dbUserId ?? null,
	role: $user?.highestRole ?? null
}));

export const staffPeerActions = createStaffPeerActionsStore({
	scope,
	token: (server) => getAuthToken(server),
	load: (_server, token) => getAdminPolicy<unknown>(token, 'staff_peer_actions'),
	changes: (onChange) => {
		type PolicySocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };
		let bound: PolicySocket | null = null;
		const stop = socket.subscribe((next: PolicySocket | null) => {
			if (next === bound) return;
			bound?.off('staff-peer-actions-updated', onChange);
			bound = next ?? null;
			bound?.on('staff-peer-actions-updated', onChange);
		});
		return () => {
			stop();
			bound?.off('staff-peer-actions-updated', onChange);
			bound = null;
		};
	}
});
