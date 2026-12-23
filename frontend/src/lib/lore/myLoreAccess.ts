/**
 * This person's own Lore rights on the current server, asked once for the whole app and asked again
 * when something may have changed them: the Lore roles, their own role, a new connection, or a
 * refused action. The server sends guests no news about Lore roles, so for them it is asked again
 * when they come back to the window.
 */
import { derived, writable, type Readable } from 'svelte/store';
import { currentUser, socket } from '$lib/socket';
import { activeServerUrl } from '$lib/serverUrl';
import { getAuthToken } from '$lib/authSession';
import { fetchMyLoreAccess } from '$lib/api/lore';
import { isGuestAccount } from '$lib/guestAccount';
import type { MyLoreAccess } from './loreAccess';

export type LoreAccessScope = { server: string; accountId: number | string | null; role: string | null; guest: boolean };

export type LoreAccessDeps = {
	scope: Readable<LoreAccessScope>;
	token: (server: string) => string | null;
	/** The rights, or null from a server that cannot say. */
	load: (token: string) => Promise<string[] | null>;
	/** Calls `onChange` when the rights may have changed; returns the unsubscribe. */
	changes?: (onChange: () => void, scope: () => LoreAccessScope | null) => () => void;
	/** Several signals in a row make one question. */
	waitMs?: number;
	/** How long until it is tried again when there is no token yet. */
	lateMs?: number;
};

export function createMyLoreAccess(deps: LoreAccessDeps) {
	let scope: LoreAccessScope | null = null;
	let account = '';
	let role: string | null = null;
	let request = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const store = writable<MyLoreAccess>({ state: 'loading' }, () => {
		const stop = deps.scope.subscribe((next) => {
			const key = JSON.stringify([next.server, next.accountId, next.guest]);
			// Another server or account never keeps the previous answer. A new role of the same
			// person keeps it until the new one is there.
			if (key !== account) store.set({ state: 'loading' });
			// A new status, picture or badge of this person changes no right.
			const same = key === account && next.role === role && scope !== null;
			account = key;
			role = next.role;
			scope = next;
			if (same) return;
			void load();
		});
		const stopChanges = deps.changes?.(() => refresh(), () => scope);
		return () => {
			stop();
			stopChanges?.();
			clearTimeout(timer);
			request += 1;
			scope = null; // whoever looks next asks again: news was missed meanwhile
		};
	});

	async function load(): Promise<void> {
		const ticket = ++request;
		if (!scope?.server || scope.accountId == null) return;
		const token = deps.token(scope.server);
		// Signed in, but the key is not there yet, as while it is renewed.
		if (!token) return refresh(deps.lateMs ?? 1000);
		let answer: MyLoreAccess;
		try {
			const rights = await deps.load(token);
			answer = rights ? { state: 'known', rights } : { state: 'unknown' };
		} catch {
			answer = { state: 'unknown' };
			// What this server said before is better than a guess.
			if (ticket === request) store.update((held) => (held.state === 'known' ? held : answer));
			return;
		}
		if (ticket === request) store.set(answer);
	}

	/** Ask again soon. */
	function refresh(wait = deps.waitMs ?? 300): void {
		clearTimeout(timer);
		timer = setTimeout(() => void load(), wait);
	}

	return { subscribe: store.subscribe, refresh: () => refresh() };
}

type NewsSocket = { on: (event: string, fn: (payload?: unknown) => void) => void; off: (event: string, fn: (payload?: unknown) => void) => void };

export const myLoreAccess = createMyLoreAccess({
	scope: derived([activeServerUrl, currentUser], ([$server, $user]): LoreAccessScope => ({
		server: $server ?? '',
		accountId: $user?.dbUserId ?? $user?.id ?? null,
		role: $user?.highestRole ?? null,
		guest: isGuestAccount($user)
	})),
	token: (server) => getAuthToken(server),
	load: fetchMyLoreAccess,
	changes: (onChange, scope) => {
		let bound: NewsSocket | null = null;
		const news = () => onChange();
		const role = (payload?: unknown) => {
			if (String((payload as { dbUserId?: unknown } | null)?.dbUserId ?? '') === String(scope()?.accountId ?? '')) onChange();
		};
		const listen = (to: NewsSocket | null) => {
			for (const event of ['lore-roles-changed', 'lore-roles-updated', 'connect']) {
				bound?.off(event, news);
				to?.on(event, news);
			}
			bound?.off('user-role-updated', role);
			to?.on('user-role-updated', role);
			bound = to;
		};
		const stop = (socket as unknown as Readable<NewsSocket | null>).subscribe((next) => { if (next !== bound) listen(next ?? null); });
		const back = () => { if (scope()?.guest) onChange(); };
		window.addEventListener('focus', back);
		return () => {
			stop();
			listen(null);
			window.removeEventListener('focus', back);
		};
	}
});
