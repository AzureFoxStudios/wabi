/**
 * Signing out also ends the sign-in on the server (`POST /api/auth/logout`): its refresh token, its
 * other tabs and its push devices. Clearing this browser alone would leave all of those running.
 *
 * Nothing here reads the current session. The caller captures the server address and the token
 * before it clears them, so a sign-out can never reach another account or another saved server.
 */

/**
 * - `ended`: the server ended this sign-in.
 * - `not-ended`: the server answered that it ended nothing (a token it no longer accepts).
 * - `failed`: no usable answer; the sign-in may still be alive.
 * - `not-sent`: there was no token, so there was no sign-in to end.
 */
export type ServerSignOut = 'ended' | 'not-ended' | 'failed' | 'not-sent';

export async function endServerSignIn(
	base: string,
	token: string | null | undefined,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = 10_000
): Promise<ServerSignOut> {
	if (!base || !token) return 'not-sent';
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchImpl(`${base}/api/auth/logout`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}` },
			credentials: 'same-origin',
			// Lets the browser finish the request when the page is closed right after.
			keepalive: true,
			signal: controller.signal
		});
		if (res.ok) return 'ended';
		return res.status === 401 ? 'not-ended' : 'failed';
	} catch {
		return 'failed';
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Drops this browser's push subscription first, because that needs a token that still works, but
 * waits for it no longer than `waitMs`, or until the page is being left.
 */
export async function signOutSequence(options: {
	base: string;
	token: string | null | undefined;
	unsubscribe: () => Promise<unknown>;
	waitMs?: number;
	/** Settles when the page is being closed or left. */
	leaving?: Promise<unknown>;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<unknown>;
}): Promise<ServerSignOut> {
	const { base, token, unsubscribe, waitMs = 5000, leaving, fetchImpl, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = options;
	const pushDone = (async () => { await unsubscribe(); })().catch(() => undefined);
	await Promise.race([pushDone, sleep(waitMs), ...(leaving ? [leaving] : [])]);
	return endServerSignIn(base, token, fetchImpl);
}

/** The sequence with what the browser offers: called once, right when the person signs out. */
export function endSignInOnServer(base: string, token: string | null): Promise<ServerSignOut> {
	const leaving = new Promise<void>((resolve) => window.addEventListener('pagehide', () => resolve(), { once: true }));
	return signOutSequence({
		base,
		token,
		leaving,
		unsubscribe: async () => {
			// Without a service worker there is no subscription, and `ready` would never settle.
			if (!('serviceWorker' in navigator) || !(await navigator.serviceWorker.getRegistration())) return;
			await (await import('$lib/pwa/pushClient')).unsubscribeWebPush(token, base);
		}
	});
}

/** Which text tells the person that the server did not confirm; null when nothing is left to say. */
export function signOutWarningKey(result: ServerSignOut, guest: boolean): string | null {
	if (result === 'ended' || result === 'not-sent') return null;
	return guest ? 'app_page.signout_not_confirmed_guest' : 'app_page.signout_not_confirmed';
}
