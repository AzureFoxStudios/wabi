/**
 * The owner's choice of how safety rules treat an admin's own messages
 * (`safety_rules_for_admins` policy), as the client sees it. The server decides; this only shows
 * the choice. Another admin's app re-reads it when the server says it changed.
 */
import { derived, writable, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { getAdminPolicy } from '$lib/api/admin';

export type SafetyAdminsMode = 'skip' | 'block' | 'full';
export const SAFETY_ADMINS_MODES: readonly SafetyAdminsMode[] = ['skip', 'block', 'full'];

/** `mode` means something only while `state` is 'ready'. */
export type SafetyRulesForAdminsState = { mode: SafetyAdminsMode; state: 'loading' | 'ready' | 'error' };
type Scope = { server: string; accountId: number | null; role: string | null };

export type SafetyRulesForAdminsDeps = {
	scope: Readable<Scope>;
	token: (server: string) => string | null;
	load: (server: string, token: string) => Promise<{ config?: unknown } | null | undefined>;
	/** Calls `onChange` when the server says the choice changed; returns the unsubscribe. */
	changes?: (onChange: () => void) => () => void;
};

/** As the server reads a stored value: nothing saved skips, anything it does not know blocks. */
export function readSafetyRulesForAdmins(config: unknown): SafetyAdminsMode {
	if (config === undefined || config === null) return 'skip';
	const mode = typeof config === 'object' ? (config as Record<string, unknown>).mode : undefined;
	return SAFETY_ADMINS_MODES.find((known) => known === mode) ?? 'block';
}

export function createSafetyRulesForAdminsStore(deps: SafetyRulesForAdminsDeps) {
	let scope: Scope | null = null;
	let key = '';
	let request = 0;
	const keyOf = (value: Scope) => `${value.server}|${value.accountId ?? ''}|${value.role ?? ''}`;

	const store = writable<SafetyRulesForAdminsState>({ mode: 'block', state: 'loading' }, () => {
		const stop = deps.scope.subscribe((next) => {
			if (keyOf(next) === key) return;
			key = keyOf(next);
			scope = next;
			void load();
		});
		const stopChanges = deps.changes?.(() => void load());
		return () => {
			stop();
			stopChanges?.();
			scope = null;
			key = '';
			request += 1;
		};
	});

	async function load(): Promise<void> {
		const ticket = ++request;
		const at = scope;
		if (!at) return;
		// A server or account switch never keeps the previous answer.
		store.set({ mode: 'block', state: 'loading' });
		const token = at.role === 'owner' || at.role === 'admin' ? deps.token(at.server) : null;
		let next: SafetyRulesForAdminsState = { mode: 'block', state: 'error' };
		if (token) {
			try {
				next = { mode: readSafetyRulesForAdmins((await deps.load(at.server, token))?.config), state: 'ready' };
			} catch {
				// Say that it could not be read; never guess a choice.
			}
		}
		if (ticket === request) store.set(next);
	}

	return { subscribe: store.subscribe, refresh: load };
}

export const safetyRulesForAdmins = createSafetyRulesForAdminsStore({
	scope: derived([activeServerUrl, currentUser], ([$server, $user]): Scope => ({
		server: $server ?? '',
		accountId: $user?.dbUserId ?? null,
		role: $user?.highestRole ?? null
	})),
	token: (server) => getAuthToken(server),
	load: (_server, token) => getAdminPolicy<unknown>(token, 'safety_rules_for_admins'),
	changes: (onChange) => {
		const EVENT = 'safety-rules-for-admins-updated';
		type PolicySocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };
		let bound: PolicySocket | null = null;
		const stop = socket.subscribe((next: PolicySocket | null) => {
			if (next === bound) return;
			bound?.off(EVENT, onChange);
			bound = next ?? null;
			bound?.on(EVENT, onChange);
		});
		return () => {
			stop();
			bound?.off(EVENT, onChange);
			bound = null;
		};
	}
});
