/**
 * A setting only the owner changes (`/api/admin/policies/<key>`), as the client sees it. Used by
 * `channelDeletionPolicy` and `accountNamesPolicy`. The server decides; this only lets the screens
 * show the right controls. Loading, unknown, unreadable and refused all read as the strict side.
 */
import { derived, writable, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { getAdminPolicy, type AdminPolicyKey } from '$lib/api/admin';

export type OwnerPolicyScope = { server: string; accountId: number | null; role: string | null };
export type OwnerPolicyState = { relaxed: boolean; state: 'loading' | 'ready' | 'error' };
export type OwnerPolicyStore = Readable<OwnerPolicyState> & { refresh: () => Promise<void> };

export type OwnerPolicyDeps = {
	scope: Readable<OwnerPolicyScope>;
	token: (server: string) => string | null;
	load: (server: string, token: string) => Promise<{ config?: unknown } | null | undefined>;
	/** True only for the one stored value that relaxes the rule. */
	relaxed: (config: Record<string, unknown>) => boolean;
	/** Calls `onChange` when the server says the setting changed; returns the unsubscribe. */
	changes?: (onChange: () => void) => () => void;
};

const eligible = (scope: OwnerPolicyScope): boolean =>
	Boolean(scope.server) && scope.accountId != null && (scope.role === 'owner' || scope.role === 'admin');
const keyOf = (scope: OwnerPolicyScope): string => `${scope.server}|${scope.accountId ?? ''}|${scope.role ?? ''}`;

export function createOwnerPolicyStore(deps: OwnerPolicyDeps): OwnerPolicyStore {
	let current: OwnerPolicyScope | null = null;
	let request = 0;

	const store = writable<OwnerPolicyState>({ relaxed: false, state: 'ready' }, () => {
		const stop = deps.scope.subscribe((scope) => {
			if (current && keyOf(scope) === keyOf(current)) return;
			current = scope;
			// A server or account switch never keeps the previous answer.
			store.set({ relaxed: false, state: eligible(scope) ? 'loading' : 'ready' });
			void load(scope);
		});
		const stopChanges = deps.changes?.(() => {
			if (current) void load(current);
		});
		return () => {
			stop();
			stopChanges?.();
			current = null;
			request += 1;
		};
	});

	async function load(scope: OwnerPolicyScope): Promise<void> {
		const ticket = ++request;
		if (!eligible(scope)) return store.set({ relaxed: false, state: 'ready' });
		const token = deps.token(scope.server);
		if (!token) return store.set({ relaxed: false, state: 'error' });
		store.update((value) => ({ ...value, state: 'loading' }));
		let next: OwnerPolicyState;
		try {
			const config = (await deps.load(scope.server, token))?.config;
			next = { relaxed: !!config && typeof config === 'object' && deps.relaxed(config as Record<string, unknown>), state: 'ready' };
		} catch {
			next = { relaxed: false, state: 'error' };
		}
		if (ticket === request) store.set(next);
	}

	return {
		subscribe: store.subscribe,
		async refresh() {
			if (current) await load(current);
		}
	};
}

/** The store for the signed-in account on the active server. */
export function activeOwnerPolicy(key: AdminPolicyKey, event: string, relaxed: OwnerPolicyDeps['relaxed']): OwnerPolicyStore {
	return createOwnerPolicyStore({
		relaxed,
		scope: derived([activeServerUrl, currentUser], ([$server, $user]): OwnerPolicyScope => ({
			server: $server ?? '',
			accountId: $user?.dbUserId ?? null,
			role: $user?.highestRole ?? null
		})),
		token: (server) => getAuthToken(server),
		load: (_server, token) => getAdminPolicy<unknown>(token, key),
		changes: (onChange) => {
			type PolicySocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };
			let bound: PolicySocket | null = null;
			const stop = socket.subscribe((next: PolicySocket | null) => {
				if (next === bound) return;
				bound?.off(event, onChange);
				bound = next ?? null;
				bound?.on(event, onChange);
				// A new connection may have missed a change.
				if (bound) onChange();
			});
			return () => {
				stop();
				bound?.off(event, onChange);
				bound = null;
			};
		}
	});
}
