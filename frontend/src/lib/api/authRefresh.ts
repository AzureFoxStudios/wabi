const browser: boolean = typeof window !== 'undefined' && typeof document !== 'undefined';
import { getAuthToken, setAuthToken, clearAuthToken, authSessionGeneration, persistRememberedAuthAfterRefresh, getPersistedRefreshToken, getRememberedWebAuthPair } from '../authSession';
import { getServerUrl, normalizeServerUrl } from '../serverUrl';
import { keepDeviceProof } from '../deviceProof';

// Refresh tokens are stored server-scoped, session-scoped (cleared when the
// tab closes), mirroring the access-token storage convention in authSession.ts.
const REFRESH_TOKEN_KEY_PREFIX = 'wabi_refresh_token:';

function normalize(value: string | null | undefined): string | null {
	if (!value) return null;
	const t = value.trim();
	return t.length > 0 ? t : null;
}

function scopeKey(serverUrl?: string | null): string {
	// Reuse the same scope derivation as authSession so the refresh token
	// lives next to its sibling access token.
	const base = normalizeServerUrl(serverUrl || getServerUrl()) || 'ssr_default';
	return `${REFRESH_TOKEN_KEY_PREFIX}${encodeURIComponent(base)}`;
}

function safeGet(key: string): string | null {
	try {
		return sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

function safeSet(key: string, value: string | null): void {
	try {
		if (value) sessionStorage.setItem(key, value);
		else sessionStorage.removeItem(key);
	} catch {
		/* ignore */
	}
}

/**
 * A window opened from this one (detachedSession.ts) never holds a refresh token: two holders of a
 * single-use token look like theft to the server, which then signs the person out everywhere. It
 * borrows access tokens from the window that does hold it. Once set, this window cannot read, keep
 * or spend a refresh token.
 */
type SessionLender = (server: string, refused: string | null) => Promise<string | null>;
let lender: SessionLender | null = null;
export function borrowSessionFrom(source: SessionLender): void {
	lender = source;
	dropCopiedRefreshTokens();
}

/**
 * A pop-up is born with a copy of its opener's sessionStorage. A refresh token works once, so a copy
 * that is used ends that sign-in for the window it came from. `keep` is a server whose sign-in the
 * browser remembers: its windows share one and take turns.
 */
export function dropCopiedRefreshTokens(keep?: string): void {
	const kept = keep ? scopeKey(keep) : null;
	try {
		for (const key of Object.keys(sessionStorage)) if (key.startsWith(REFRESH_TOKEN_KEY_PREFIX) && key !== kept) sessionStorage.removeItem(key);
	} catch {
		/* ignore */
	}
}

async function borrow(base: string, generation: number): Promise<boolean> {
	const before = getAuthToken(base);
	const token = normalize(await lender!(base, before).catch(() => null));
	if (!token || authSessionGeneration(base) !== generation || getAuthToken(base) !== before) return false;
	setAuthToken(token, base);
	return true;
}

export function getRefreshToken(serverUrl?: string | null): string | null {
	if (!browser || lender) return null;
	const session = normalize(safeGet(scopeKey(serverUrl)));
	if (session) return session;
	// Killed tab/PWA: sessionStorage is empty but "remember me" kept the pair.
	const remembered = getPersistedRefreshToken(serverUrl);
	if (remembered) safeSet(scopeKey(serverUrl), remembered);
	return remembered;
}

export function setRefreshToken(token: string | null, serverUrl?: string | null): void {
	if (!browser || lender) return;
	if (token) keptElsewhere.delete(normalizeServerUrl(serverUrl || getServerUrl()) ?? '');
	safeSet(scopeKey(serverUrl), normalize(token) ?? null);
}

export function clearRefreshToken(serverUrl?: string | null): void {
	setRefreshToken(null, serverUrl);
}

/**
 * Stampede guard: a single in-flight refresh promise shared across all 401
 * handlers. Concurrent expired requests wait on this instead of each firing
 * their own refresh (which would burn the single-use refresh token N times).
 */
const inFlight = new Map<string, Promise<boolean>>();

/**
 * Refresh tokens are single-use, so tabs of the same browser take turns: one
 * refreshes while the others wait and then adopt its result.
 */
function withRefreshLock(base: string, run: () => Promise<boolean>): Promise<boolean> {
	const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
	if (!locks?.request) return Promise.resolve().then(run);
	return locks.request(`wabi-auth-refresh:${base}`, run);
}

/**
 * A refresh token works once. When the line has a hole, the server has often used it up already and
 * its answer still comes, once the signal is back. Giving up before that loses the new pair, and
 * asking again with the used one ends the sign-in. So this waits longer than any other request.
 */
export const RENEWAL_PATIENCE_MS = 60_000;

/**
 * Whether a refused request means that this person has to sign in again. Not as long as the sign-in
 * can still be renewed: a renewal that hangs on a bad line has not failed.
 */
export function signInIsOver(serverUrl?: string | null): boolean {
	if (!browser || lender) return false;
	const base = normalizeServerUrl(serverUrl || getServerUrl());
	return !getAuthToken(base) || !getRefreshToken(base);
}

/** Servers where this window was a guest whose place another window kept. */
const keptElsewhere = new Set<string>();
export const placeWasKept = (serverUrl?: string | null): boolean => keptElsewhere.has(normalizeServerUrl(serverUrl || getServerUrl()) ?? '');
/** What the server says then (`KEPT_ALREADY` in core/crates/wabi-server/src/api/auth.rs). */
const KEPT_ALREADY = 'This place is kept already';
/** The other window has the answer a moment after the server has ended this one's sign-in. */
const KEPT_PATIENCE_MS = 8_000;

/**
 * Exchange the stored refresh token for a fresh access+refresh pair.
 * Returns true on success. Never throws — a false means "re-authenticate".
 */
export async function tryRefresh(serverUrl?: string | null): Promise<boolean> {
	const base = normalizeServerUrl(serverUrl || getServerUrl());
	if (!browser || !base) return false;
	const generation = authSessionGeneration(base);
	const key = JSON.stringify([base, generation]);
	const existing = inFlight.get(key);
	if (existing) return existing;
	if (lender) {
		const lent = borrow(base, generation).finally(() => inFlight.delete(key));
		inFlight.set(key, lent);
		return lent;
	}
	// Resolve and capture the server/account before yielding. Never send a token
	// to whichever server happens to be selected when the request resumes.
	let refreshToken = getRefreshToken(base);
	let accessBefore = getAuthToken(base);
	if (!refreshToken || !accessBefore) return false;
	const stillCurrent = () => authSessionGeneration(base) === generation && getAuthToken(base) === accessBefore && getRefreshToken(base) === refreshToken;
	const pending = withRefreshLock(base, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), RENEWAL_PATIENCE_MS);
		try {
			if (!stillCurrent()) return false;
			// Another tab may have rotated the pair while this one waited. Replaying
			// our used refresh token would make the server revoke every session.
			const remembered = getRememberedWebAuthPair(base);
			if (remembered && remembered.refreshToken !== refreshToken) {
				setAuthToken(remembered.accessToken, base);
				setRefreshToken(remembered.refreshToken, base);
				const remaining = accessTokenExpiresInMs(remembered.accessToken);
				if (remaining === null || remaining > 60_000) return true;
				accessBefore = remembered.accessToken;
				refreshToken = remembered.refreshToken;
			}
			const res = await fetch(`${base}/api/auth/refresh`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				credentials: 'include',
				signal: controller.signal,
				body: JSON.stringify({ refreshToken })
			});

			// 401 here means the refresh token itself is expired/revoked/reused.
			// Surface as "needs login" — do NOT recurse into another refresh.
			if (!res.ok) {
				const said = res.status === 401 ? await res.json().catch(() => null) as { error?: unknown } | null : null;
				if (String(said?.error).includes(KEPT_ALREADY)) {
					for (const until = Date.now() + KEPT_PATIENCE_MS; stillCurrent(); await new Promise((next) => setTimeout(next, 250))) {
						const members = getRememberedWebAuthPair(base);
						if (members && members.refreshToken !== refreshToken) {
							setAuthToken(members.accessToken, base);
							setRefreshToken(members.refreshToken, base);
							return true;
						}
						if (Date.now() >= until) break;
					}
					if (stillCurrent()) keptElsewhere.add(base);
				}
				if ((res.status === 401 || res.status === 403) && stillCurrent()) {
					clearRefreshToken(base);
					clearAuthToken(base);
				}
				return false;
			}

			const data = (await res.json()) as {
				accessToken?: string;
				refreshToken?: string;
				token?: string;
			} | null;

			if (!data) return false;

			const newAccess = data.accessToken || data.token;
			if (!newAccess || !stillCurrent()) return false;

			setAuthToken(newAccess, base);
			// Rotate: a fresh refresh token comes back; if absent, keep the old.
			if (data.refreshToken) setRefreshToken(data.refreshToken, base);
			keepDeviceProof(data, base);
			persistRememberedAuthAfterRefresh(base);
			return true;
		} catch {
			// Network failure — don't clear tokens; caller can retry later.
			return false;
		} finally {
			clearTimeout(timeout);
			if (inFlight.get(key) === pending) inFlight.delete(key);
		}
	});
	inFlight.set(key, pending);
	return pending;
}

/** Milliseconds until the JWT `exp`, or null when it cannot be read. */
export function accessTokenExpiresInMs(token: string | null | undefined, now = Date.now()): number | null {
	if (!token) return null;
	const body = token.split('.')[1];
	if (!body) return null;
	try {
		const padded = body.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - body.length % 4) % 4);
		const exp = JSON.parse(atob(padded))?.exp;
		return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 - now : null;
	} catch {
		return null;
	}
}

/**
 * Renew the access token ahead of use when it is expired or about to expire.
 *
 * A remembered PWA that was killed while the user was in another app wakes up
 * with an expired 15-minute access token. Refreshing here, before the socket
 * connects, keeps that launch (or a return to a call) from ever showing a
 * login screen. Offline/transient failures change nothing, so the existing
 * socket and request 401 handling still gets its own retry. Bounded so boot is
 * never held hostage by a dead network.
 */
export async function ensureFreshAccessToken(
	serverUrl?: string | null,
	options: { skewMs?: number; timeoutMs?: number } = {}
): Promise<boolean> {
	if (!browser) return false;
	const base = normalizeServerUrl(serverUrl || getServerUrl());
	if (!base) return false;
	const remaining = accessTokenExpiresInMs(getAuthToken(base));
	if (remaining === null || remaining > (options.skewMs ?? 60_000)) return true;
	if (!lender && !getRefreshToken(base)) return false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			tryRefresh(base),
			new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), options.timeoutMs ?? 4000); })
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
