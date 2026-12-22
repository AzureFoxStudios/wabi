/**
 * The owner's "Admins can add call helper machines" switch (`call_helper_machines` policy), as
 * the client sees it. The server decides who may make or use such a code; this only shows it.
 * A refused or failed read is an error, shown as not known, with the switch off and disabled.
 */
import { derived, writable, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { getAdminPolicy } from '$lib/api/admin';

export type CallHelperPolicyState = {
	adminsMayAdd: boolean;
	changedBy: number | null;
	changedAt: string | null;
	state: 'loading' | 'ready' | 'error';
};

export type CallHelperPolicyScope = { server: string; accountId: number | null; role: string | null };

export type CallHelperPolicyDeps = {
	scope: Readable<CallHelperPolicyScope>;
	token: (server: string) => string | null;
	load: (server: string, token: string) => Promise<{ config?: unknown } | null | undefined>;
	/** Calls `onChange` when the server says the switch changed; returns the unsubscribe. */
	changes?: (onChange: () => void) => () => void;
};

const OFF: CallHelperPolicyState = { adminsMayAdd: false, changedBy: null, changedAt: null, state: 'ready' };

/** Reads a stored value; anything but a real boolean `true` means the owner alone. */
export function readCallHelperPolicy(config: unknown): Omit<CallHelperPolicyState, 'state'> {
	const value = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
	return {
		adminsMayAdd: value.adminsMayAdd === true,
		changedBy: typeof value.changedBy === 'number' && Number.isSafeInteger(value.changedBy) ? value.changedBy : null,
		changedAt: typeof value.changedAt === 'string' && value.changedAt ? value.changedAt : null
	};
}

function eligible(scope: CallHelperPolicyScope): boolean {
	return Boolean(scope.server) && scope.accountId != null && (scope.role === 'owner' || scope.role === 'admin');
}

function scopeKey(scope: CallHelperPolicyScope): string {
	return `${scope.server}|${scope.accountId ?? ''}|${scope.role ?? ''}`;
}

export function createCallHelperPolicyStore(deps: CallHelperPolicyDeps) {
	let currentKey = '';
	let currentScope: CallHelperPolicyScope | null = null;
	let request = 0;

	const store = writable<CallHelperPolicyState>({ ...OFF }, () => {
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

	async function load(scope: CallHelperPolicyScope): Promise<void> {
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
			store.set({ ...readCallHelperPolicy(result?.config), state: 'ready' });
		} catch {
			// Not known: the row says so and stays disabled.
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

const scope = derived([activeServerUrl, currentUser], ([$server, $user]): CallHelperPolicyScope => ({
	server: $server ?? '',
	accountId: $user?.dbUserId ?? null,
	role: $user?.highestRole ?? null
}));

export const callHelperPolicy = createCallHelperPolicyStore({
	scope,
	token: (server) => getAuthToken(server),
	load: (_server, token) => getAdminPolicy<unknown>(token, 'call_helper_machines'),
	changes: (onChange) => {
		type PolicySocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };
		let bound: PolicySocket | null = null;
		const stop = socket.subscribe((next: PolicySocket | null) => {
			if (next === bound) return;
			bound?.off('call-helper-machines-updated', onChange);
			bound = next ?? null;
			bound?.on('call-helper-machines-updated', onChange);
		});
		return () => {
			stop();
			bound?.off('call-helper-machines-updated', onChange);
			bound = null;
		};
	}
});

/** What Admin › Infrastructure shows for the switch. */
export function callHelperRowView({ owner, state, adminsMayAdd, saving }: {
	owner: boolean;
	state: CallHelperPolicyState['state'];
	adminsMayAdd: boolean;
	saving: boolean;
}) {
	return {
		checked: state === 'ready' && adminsMayAdd,
		disabled: !owner || state !== 'ready' || saving,
		hintKey: owner ? ('infra.call_helper_hint' as const) : ('infra.call_helper_hint_admin' as const),
		showOwnerOnlyNote: !owner,
		showLoadError: state === 'error'
	};
}

/** The line that says who made the code a machine was paired with; a name falls back to the account number. */
export function helperAddedByView(
	node: { pairedBy?: number | null },
	nameOf: (accountId: number) => string | null | undefined = () => null
): { key: 'infra.helper_added_by'; values: { name: string } } | { key: 'infra.helper_added_by_unknown'; values: Record<string, never> } {
	const id = node.pairedBy;
	if (typeof id !== 'number') return { key: 'infra.helper_added_by_unknown', values: {} };
	return { key: 'infra.helper_added_by', values: { name: nameOf(id) || `#${id}` } };
}
