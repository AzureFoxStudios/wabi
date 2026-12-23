/**
 * Ending a sign-in on its server when somebody signs out in the app. Without it
 * the sign-in, and every file link made with it, would work until it ran out.
 *
 * `server` and `token` are given by the caller, who takes them before the local
 * session is cleared: with several saved servers the request must go to the
 * server the token belongs to.
 */
export type SignOutResult = 'ended' | 'not-ended' | 'failed' | 'not-sent';

const REQUEST_TIMEOUT_MS = 10_000;

/** 401 is `not-ended`: the server ended nothing (an old token that ran out). Never throws. */
export async function endServerSignIn(
	server: string,
	token: string | null | undefined,
	fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init)
): Promise<SignOutResult> {
	if (!server || !token) return 'not-sent';
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetchImpl(`${server}/api/auth/logout`, {
			method: 'POST',
			credentials: 'same-origin',
			headers: { Authorization: `Bearer ${token}` },
			signal: controller.signal
		});
		return response.ok ? 'ended' : response.status === 401 ? 'not-ended' : 'failed';
	} catch {
		return 'failed';
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Stop this device's notifications, then end the sign-in. In this order, because
 * the server refuses the first with a token that has ended; and after `waitMs` at
 * most, because a browser can wait for its service worker for ever.
 */
export async function signOutSequence(options: {
	server: string;
	token: string | null | undefined;
	unsubscribe: () => Promise<unknown>;
	waitMs?: number;
	fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
	sleep?: (ms: number) => Promise<unknown>;
}): Promise<SignOutResult> {
	const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
	const unsubscribed = Promise.resolve().then(options.unsubscribe).catch(() => undefined);
	await Promise.race([unsubscribed, sleep(options.waitMs ?? 5000)]);
	return endServerSignIn(options.server, options.token, options.fetchImpl);
}
