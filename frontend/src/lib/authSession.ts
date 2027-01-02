import { normalizeServerUrl, resolveServerUrl } from './serverUrl';
import { clearRefreshToken, getRefreshToken } from './api/authRefresh';
import { nativeAuthQueue } from './nativeAuthQueue';

const nativeRememberedScopes = new Set<string>();

export function markNativeAuthRemembered(serverUrl: string): void {
	nativeRememberedScopes.add(resolveServerScope(serverUrl));
}

/**
 * Successful refresh rotates the remembered pair as well: the native
 * credential store for installed apps, and web storage for browsers/PWAs.
 * Without the web half, the remembered copy keeps a rotated-away refresh
 * token and the 30-day inactivity window never renews.
 */
export function persistRememberedAuthAfterRefresh(serverUrl: string): void {
	const scope = resolveServerScope(serverUrl);
	if (nativeRememberedScopes.has(scope)) {
		setPersistentAuthToken(getAuthToken(serverUrl), serverUrl);
		return;
	}
	if (isTauriLikeRuntime()) {
		// A saved server that is not the open one is renewed too, and nothing on this page has asked
		// the store about it yet.
		const generation = authSessionGeneration(scope);
		const renewed = getAuthToken(scope);
		void import('./nativeAuthPersistence')
			.then(({ keepRenewalIfRemembered }) => {
				// Signed out, or in again, in the meantime: what was asked for then stands.
				if (authSessionGeneration(scope) === generation && getAuthToken(scope) === renewed) return keepRenewalIfRemembered(scope);
			})
			.catch((error) => console.warn('[auth] Native remember-me storage unavailable:', error));
		return;
	}
	if (browser && ownRememberedToken(serverUrl)) {
		setPersistentAuthToken(getAuthToken(serverUrl), serverUrl);
	}
}

// This module is imported transitively by bun:test suites, so keep it free of
// SvelteKit virtual-module imports. Runtime detection below uses only browser
// globals and dynamically imports native helpers when needed.
const browser: boolean = typeof window !== 'undefined' && typeof document !== 'undefined';

const LEGACY_AUTH_TOKEN_KEY = 'authToken';
const LEGACY_SESSION_ID_KEY = 'sessionId';
const LEGACY_USERNAME_KEY = 'username';
const LEGACY_DB_USER_ID_KEY = 'dbUserId';
const LEGACY_SCOPED_SESSION_AUTH_TOKEN_KEY = 'wabi_auth_token';
const LEGACY_SCOPED_SESSION_GUEST_SESSION_ID_KEY = 'wabi_guest_session_id';
const SESSION_AUTH_TOKEN_KEY_PREFIX = 'wabi_auth_token:';
const SESSION_GUEST_SESSION_ID_KEY_PREFIX = 'wabi_guest_session_id:';
const SESSION_SIGNED_OUT_KEY_PREFIX = 'wabi_signed_out_here:';
const SESSION_TEMP_GUEST_KEY_PREFIX = 'wabi_temp_guest:';
const GUEST_LEAVES_KEY_PREFIX = 'wabi_guest_leaves:';
const PERSISTED_AUTH_TOKEN_KEY_PREFIX = 'wabi_persisted_auth_token:';
const PERSISTED_REFRESH_TOKEN_KEY_PREFIX = 'wabi_persisted_refresh_token:';
const STORED_USERNAME_KEY_PREFIX = 'wabi_username:';
const STORED_DB_USER_ID_KEY_PREFIX = 'wabi_db_user_id:';

const hydratedServerScopes = new Set<string>();
const sessionClearListeners = new Set<(server: string, signIn: string | null | undefined) => void>();
const sessionGenerations = new Map<string, number>();

/** Distinguish logout/re-login to the same account from the previous session. */
export function authSessionGeneration(serverUrl?: string | null): number {
	return sessionGenerations.get(resolveServerScope(serverUrl)) ?? 0;
}

/** The servers whose key each access token is that this window has held. A community with several addresses has one for all. */
const serversOfKey = new Map<string, Set<string>>();
function noteKey(token: string | null, scope: string): string | null {
	if (token) (serversOfKey.get(token) ?? serversOfKey.set(token, new Set()).get(token)!).add(scope);
	return token;
}

/** This access token came from another server than the one the address belongs to, so it must not go there. */
export function isKeyOfAnotherServer(token: string, url: string): boolean {
	const servers = serversOfKey.get(token);
	return servers !== undefined && ![...servers].some((server) => url === server || url.startsWith(`${server}/`));
}

/** What this app may read of its own access token. It proves nothing; only the server checks it. */
function tokenClaims(token: string | null): { jti?: unknown; sub?: unknown; username?: unknown; is_guest?: unknown } | null {
	try {
		const body = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
		const bytes = Uint8Array.from(atob(body + '='.repeat((4 - (body.length % 4)) % 4)), (char) => char.charCodeAt(0));
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
}

/**
 * Which sign-in this tab uses: the same after a renewal, another one for another person or a second
 * sign-in. Null without a token, or with one from a server that does not name its sign-ins.
 */
export function currentSignInId(serverUrl?: string | null): string | null {
	return signInIdOf(tokenClaims(getAuthToken(serverUrl)));
}

/** The sign-in of a guest: an account for this visit only. */
export const isGuestToken = (token: string | null): boolean => tokenClaims(token)?.is_guest === true;

/** Where something is kept that belongs to one account on this window's server. Null for guests and without a sign-in. */
export function keyOfAccount(name: string, token: string | null | undefined = getAuthToken()): string | null {
	const claims = tokenClaims(token ?? null);
	const account = claims?.is_guest === true ? NaN : Number(claims?.sub);
	return Number.isInteger(account) && account > 0 ? `${name}:${resolveServerScope()}|${account}` : null;
}

function signInIdOf(claims: { jti?: unknown } | null): string | null {
	const jti = claims?.jti;
	return typeof jti === 'string' && jti.includes('.') ? jti.slice(0, jti.indexOf('.')) : null;
}

/**
 * Tabs share localStorage but each has a sign-in of its own, so what the browser remembers can
 * belong to somebody else, or to a second sign-in. Tokens that do not say whose they are count as
 * the same, as they always did.
 */
export function sameSignIn(a: string, b: string): boolean {
	if (a === b) return true;
	const [first, second] = [tokenClaims(a), tokenClaims(b)];
	const [firstId, secondId] = [signInIdOf(first), signInIdOf(second)];
	if (firstId && secondId) return firstId === secondId;
	return first?.sub === undefined || second?.sub === undefined || first.sub === second.sub;
}

/** The remembered access token, unless this tab uses, or has just ended, another sign-in. */
function ownRememberedToken(serverUrl?: string | null): string | null {
	const remembered = normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl)));
	if (!remembered || safeSessionGet(signedOutHereKey(serverUrl))) return null;
	const own = normalizeSecret(safeSessionGet(scopedKey(SESSION_AUTH_TOKEN_KEY_PREFIX, resolveServerScope(serverUrl))));
	return !own || sameSignIn(own, remembered) ? remembered : null;
}

/** The browser still remembers a sign-in for this server. After a sign-out here that is another tab's. */
export function browserRemembersSignIn(serverUrl?: string | null): boolean {
	return browser && Boolean(normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl))));
}

/** This window's sign-in is still there after the browser or the app was closed. */
export function signInIsRemembered(serverUrl?: string | null): boolean {
	return nativeRememberedScopes.has(resolveServerScope(serverUrl)) || ownRememberedToken(serverUrl) !== null;
}

/** Set in a tab that signed out while the browser remembers somebody else: it must not become them. */
function signedOutHereKey(serverUrl?: string | null): string {
	return scopedKey(SESSION_SIGNED_OUT_KEY_PREFIX, resolveServerScope(serverUrl));
}

/**
 * Makes the stored name and account number, which all tabs share, those of this tab's own token.
 * Without that a tab would come back from a reload under the name of whoever signed in last.
 */
export function adoptIdentityFromToken(serverUrl?: string | null): void {
	const claims = tokenClaims(getAuthToken(serverUrl));
	const id = Number(claims?.sub);
	if (claims?.is_guest === true && typeof claims.username === 'string') {
		// A guest has no stored account number, and their name is the one in the token.
		setStoredDbUserId(null, serverUrl);
		setStoredUsername(claims.username, serverUrl);
		return;
	}
	if (!claims || claims.is_guest === true || !Number.isInteger(id) || id <= 0) return;
	if (getStoredDbUserId(serverUrl) === id && getStoredUsername(serverUrl)) return;
	setStoredDbUserId(id, serverUrl);
	if (typeof claims.username === 'string') setStoredUsername(claims.username, serverUrl);
}

/**
 * Explicit session boundaries also retire memory owned by unmounted surfaces. `signIn` is the
 * sign-in that was cleared, as `currentSignInId` names it, or undefined when this tab had none.
 */
export function onAuthSessionCleared(listener: (server: string, signIn: string | null | undefined) => void): () => void {
	sessionClearListeners.add(listener);
	return () => { sessionClearListeners.delete(listener); };
}

/** The same, for a sign-out of this window's own server. Another window's server is not its business. */
export function onSignedOutHere(listener: () => void): () => void {
	return onAuthSessionCleared((server) => { if (server === resolveServerScope()) listener(); });
}

function normalizeSecret(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function resolveServerScope(serverUrl?: string | null): string {
	const normalized = normalizeServerUrl(serverUrl || '');
	if (normalized) return normalized;
	if (!browser) return 'ssr_default';
	return normalizeServerUrl(resolveServerUrl().url) || 'browser_default';
}

function scopedKey(prefix: string, serverScope: string): string {
	return `${prefix}${encodeURIComponent(serverScope)}`;
}

function isTauriLikeRuntime(): boolean {
	if (!browser) return false;
	const runtime = window as Window & {
		__TAURI__?: unknown;
		__TAURI_CORE__?: unknown;
		__TAURI_INTERNALS__?: unknown;
	};
	if (runtime.__TAURI__ || runtime.__TAURI_CORE__ || runtime.__TAURI_INTERNALS__) return true;
	const { protocol, hostname } = window.location;
	if (protocol === 'tauri:' || protocol === 'asset:' || hostname === 'tauri.localhost') return true;
	return typeof navigator !== 'undefined' && navigator.userAgent.toLowerCase().includes('tauri');
}

function safeSessionGet(key: string): string | null {
	try {
		return sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

function safeSessionSet(key: string, value: string | null): void {
	try {
		if (value) sessionStorage.setItem(key, value);
		else sessionStorage.removeItem(key);
	} catch {
		// Ignore storage failures.
	}
}

function safeLocalGet(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function safeLocalSet(key: string, value: string | null): void {
	try {
		if (value) localStorage.setItem(key, value);
		else localStorage.removeItem(key);
	} catch {
		// Ignore storage failures.
	}
}

function persistentTokenKey(serverUrl?: string | null): string {
	return scopedKey(PERSISTED_AUTH_TOKEN_KEY_PREFIX, resolveServerScope(serverUrl));
}

function persistentRefreshKey(serverUrl?: string | null): string {
	return scopedKey(PERSISTED_REFRESH_TOKEN_KEY_PREFIX, resolveServerScope(serverUrl));
}

/**
 * Remembered browser/PWA refresh token. Web storage only; installed Tauri
 * clients keep theirs in the OS credential store and never read this.
 * A tab/PWA that was killed has an empty sessionStorage, so this is what lets
 * the next launch renew an expired access token instead of asking for a login.
 */
export function getPersistedRefreshToken(serverUrl?: string | null): string | null {
	if (!browser || isTauriLikeRuntime()) return null;
	// Only honour it alongside a remembered access token, so logout and
	// "remember me" off can never leave an orphaned refresh token live.
	if (!ownRememberedToken(serverUrl)) return null;
	return normalizeSecret(safeLocalGet(persistentRefreshKey(serverUrl)));
}

/**
 * The remembered browser pair as the most recent tab left it. Tabs share
 * localStorage but each keeps its own sessionStorage copy, so this is how a
 * tab learns that another tab already rotated the refresh token.
 */
export function getRememberedWebAuthPair(serverUrl?: string | null): { accessToken: string; refreshToken: string } | null {
	const refreshToken = getPersistedRefreshToken(serverUrl);
	const accessToken = refreshToken ? normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl))) : null;
	return accessToken && refreshToken ? { accessToken, refreshToken } : null;
}

/** Native bootstrap uses this only to migrate old plaintext remember-me state. */
export function getPlaintextPersistentAuthTokenForMigration(serverUrl?: string | null): string | null {
	if (!browser) return null;
	return normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl)));
}

/** Remove a migrated plaintext remember-me token after native persistence succeeds. */
export function clearPlaintextPersistentAuthTokenForMigration(serverUrl?: string | null): void {
	if (!browser) return;
	safeLocalSet(persistentTokenKey(serverUrl), null);
}

function hydrateLegacyAuthSecrets(serverUrl?: string | null): void {
	if (!browser) return;
	const serverScope = resolveServerScope(serverUrl);
	if (hydratedServerScopes.has(serverScope)) return;
	hydratedServerScopes.add(serverScope);

	const scopedAuthTokenKey = scopedKey(SESSION_AUTH_TOKEN_KEY_PREFIX, serverScope);
	const scopedGuestSessionKey = scopedKey(SESSION_GUEST_SESSION_ID_KEY_PREFIX, serverScope);
	const scopedUsernameKey = scopedKey(STORED_USERNAME_KEY_PREFIX, serverScope);
	const scopedDbUserIdKey = scopedKey(STORED_DB_USER_ID_KEY_PREFIX, serverScope);
	try {
		const authToken =
			normalizeSecret(safeSessionGet(scopedAuthTokenKey)) ||
			normalizeSecret(safeSessionGet(LEGACY_SCOPED_SESSION_AUTH_TOKEN_KEY)) ||
			normalizeSecret(safeLocalGet(LEGACY_AUTH_TOKEN_KEY));
		const guestSessionId =
			normalizeSecret(safeSessionGet(scopedGuestSessionKey)) ||
			normalizeSecret(safeSessionGet(LEGACY_SCOPED_SESSION_GUEST_SESSION_ID_KEY)) ||
			normalizeSecret(safeLocalGet(LEGACY_SESSION_ID_KEY));
		const username =
			normalizeSecret(safeLocalGet(scopedUsernameKey)) ||
			normalizeSecret(safeLocalGet(LEGACY_USERNAME_KEY));
		const dbUserId = normalizeSecret(safeLocalGet(scopedDbUserIdKey)) || normalizeSecret(safeLocalGet(LEGACY_DB_USER_ID_KEY));

		safeSessionSet(scopedAuthTokenKey, authToken);
		safeSessionSet(scopedGuestSessionKey, guestSessionId);
		safeLocalSet(scopedUsernameKey, username);
		safeLocalSet(scopedDbUserIdKey, dbUserId);
	} catch {
		// Ignore storage failures.
	} finally {
		try {
			sessionStorage.removeItem(LEGACY_SCOPED_SESSION_AUTH_TOKEN_KEY);
			sessionStorage.removeItem(LEGACY_SCOPED_SESSION_GUEST_SESSION_ID_KEY);
			localStorage.removeItem(LEGACY_AUTH_TOKEN_KEY);
			localStorage.removeItem(LEGACY_SESSION_ID_KEY);
			localStorage.removeItem(LEGACY_USERNAME_KEY);
			localStorage.removeItem(LEGACY_DB_USER_ID_KEY);
		} catch {
			// Ignore storage failures.
		}
	}
}

export function getAuthToken(serverUrl?: string | null): string | null {
	hydrateLegacyAuthSecrets(serverUrl);
	if (!browser) return null;
	const scope = resolveServerScope(serverUrl);
	const sessionToken = normalizeSecret(safeSessionGet(scopedKey(SESSION_AUTH_TOKEN_KEY_PREFIX, scope)));
	if (sessionToken) return noteKey(sessionToken, scope);

	// Browser/PWA remember-me remains web storage. Installed Tauri clients are
	// hydrated from the OS credential store by hooks.client.ts before page
	// hydration. The localStorage read here exists only for migration from older
	// installed builds and normal web clients.
	const persistedToken = ownRememberedToken(scope);
	if (persistedToken) {
		safeSessionSet(scopedKey(SESSION_AUTH_TOKEN_KEY_PREFIX, scope), persistedToken);
		return noteKey(persistedToken, scope);
	}
	return null;
}

export function setAuthToken(token: string | null | undefined, serverUrl?: string | null): void {
	if (!browser) return;
	const scope = resolveServerScope(serverUrl);
	const normalized = noteKey(normalizeSecret(token), scope);
	safeSessionSet(scopedKey(SESSION_AUTH_TOKEN_KEY_PREFIX, scope), normalized);
	if (normalized) safeSessionSet(signedOutHereKey(serverUrl), null);
	safeLocalSet(LEGACY_AUTH_TOKEN_KEY, null);
}

export function setPersistentAuthToken(token: string | null | undefined, serverUrl?: string | null): void {
	if (!browser) return;
	const normalized = normalizeSecret(token);
	const scope = resolveServerScope(serverUrl);

	if (isTauriLikeRuntime()) {
		// Installed apps never create a new plaintext persistent auth token.
		// The native helper fails closed: if the OS credential store is missing,
		// remember-me simply will not survive process death.
		safeLocalSet(scopedKey(PERSISTED_AUTH_TOKEN_KEY_PREFIX, scope), null);
		if (normalized) nativeRememberedScopes.add(scope);
		else nativeRememberedScopes.delete(scope);
		const generation = authSessionGeneration(scope);
		const refreshToken = normalized ? getRefreshToken(scope) : null;
		void nativeAuthQueue.run(scope, async (current) => {
			const { persistNativeAuthToken } = await import('./nativeAuthPersistence');
			if (!current() || authSessionGeneration(scope) !== generation) return;
			await persistNativeAuthToken(normalized, scope, refreshToken);
		})
			.catch((error) => console.warn('[auth] Native remember-me storage unavailable:', error));
		return;
	}

	safeLocalSet(scopedKey(PERSISTED_AUTH_TOKEN_KEY_PREFIX, scope), normalized);
	// Remember the rotating refresh token with the access token (or drop both),
	// so a killed PWA can renew its session on the next launch.
	safeLocalSet(scopedKey(PERSISTED_REFRESH_TOKEN_KEY_PREFIX, scope), normalized ? getRefreshToken(scope) : null);
}

/** Forgets this tab's sign-in. What the browser remembers of another sign-in stays. */
export function clearAuthToken(serverUrl?: string | null): void {
	if (!browser) return;
	const own = getAuthToken(serverUrl);
	const remembered = isTauriLikeRuntime() ? null : normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl)));
	setAuthToken(null, serverUrl);
	if (remembered && !(own && sameSignIn(own, remembered))) safeSessionSet(signedOutHereKey(serverUrl), '1');
	else setPersistentAuthToken(null, serverUrl);
}

export function getGuestSessionId(serverUrl?: string | null): string | null {
	hydrateLegacyAuthSecrets(serverUrl);
	if (!browser) return null;
	return normalizeSecret(safeSessionGet(scopedKey(SESSION_GUEST_SESSION_ID_KEY_PREFIX, resolveServerScope(serverUrl))));
}

export function setGuestSessionId(sessionId: string | null | undefined, serverUrl?: string | null): void {
	if (!browser) return;
	const normalized = normalizeSecret(sessionId);
	safeSessionSet(scopedKey(SESSION_GUEST_SESSION_ID_KEY_PREFIX, resolveServerScope(serverUrl)), normalized);
	safeLocalSet(LEGACY_SESSION_ID_KEY, null);
}

/**
 * Whether this tab is a guest's. The token says so, as long as there is one: another tab may have kept
 * the place meanwhile, and this tab then goes on with the member's. Without one it is what the tab was.
 */
export function isTemporaryGuestSession(serverUrl?: string | null): boolean {
	if (!browser) return false;
	const guest = tokenClaims(getAuthToken(serverUrl))?.is_guest;
	return typeof guest === 'boolean' ? guest : safeSessionGet(scopedKey(SESSION_TEMP_GUEST_KEY_PREFIX, resolveServerScope(serverUrl))) === '1';
}

export function setTemporaryGuestSession(active: boolean, serverUrl?: string | null): void {
	if (!browser) return;
	safeSessionSet(scopedKey(SESSION_TEMP_GUEST_KEY_PREFIX, resolveServerScope(serverUrl)), active ? '1' : null);
}

/**
 * The app can be newer than the server it talks to, and an older server deletes a guest as soon as they
 * leave. It says so by saying nothing about a place that waits; then a reload starts a new visit.
 */
export const guestLeavesForGood = (serverUrl?: string | null): boolean =>
	browser && safeLocalGet(scopedKey(GUEST_LEAVES_KEY_PREFIX, resolveServerScope(serverUrl))) === '1';
export function setGuestLeavesForGood(leaves: boolean, serverUrl?: string | null): void {
	if (browser) safeLocalSet(scopedKey(GUEST_LEAVES_KEY_PREFIX, resolveServerScope(serverUrl)), leaves ? '1' : null);
}

export function clearGuestSessionId(serverUrl?: string | null): void {
	setGuestSessionId(null, serverUrl);
}

export function getStoredUsername(serverUrl?: string | null): string | null {
	hydrateLegacyAuthSecrets(serverUrl);
	if (!browser) return null;
	return normalizeSecret(safeLocalGet(scopedKey(STORED_USERNAME_KEY_PREFIX, resolveServerScope(serverUrl))));
}

export function setStoredUsername(username: string | null | undefined, serverUrl?: string | null): void {
	if (!browser) return;
	safeLocalSet(scopedKey(STORED_USERNAME_KEY_PREFIX, resolveServerScope(serverUrl)), normalizeSecret(username));
}

export function clearStoredUsername(serverUrl?: string | null): void {
	setStoredUsername(null, serverUrl);
}

export function getStoredDbUserId(serverUrl?: string | null): number | null {
	hydrateLegacyAuthSecrets(serverUrl);
	const raw = browser ? normalizeSecret(safeLocalGet(scopedKey(STORED_DB_USER_ID_KEY_PREFIX, resolveServerScope(serverUrl)))) : null;
	if (!raw) return null;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function setStoredDbUserId(dbUserId: number | string | null | undefined, serverUrl?: string | null): void {
	if (!browser) return;
	const normalized = typeof dbUserId === 'number' ? String(dbUserId) : normalizeSecret(dbUserId);
	safeLocalSet(scopedKey(STORED_DB_USER_ID_KEY_PREFIX, resolveServerScope(serverUrl)), normalized);
}

export function clearStoredDbUserId(serverUrl?: string | null): void {
	setStoredDbUserId(null, serverUrl);
}

export function clearStoredIdentity(serverUrl?: string | null): void {
	// It names whoever the browser still remembers, for example in another tab.
	const remembered = tokenClaims(browser ? normalizeSecret(safeLocalGet(persistentTokenKey(serverUrl))) : null);
	if (remembered?.sub !== undefined && Number(remembered.sub) === getStoredDbUserId(serverUrl)) return;
	clearStoredUsername(serverUrl);
	clearStoredDbUserId(serverUrl);
}

export function clearAuthSession(serverUrl?: string | null): void {
	const server = resolveServerScope(serverUrl);
	// Undefined: this tab had no sign-in, so there is nothing to tell other tabs.
	const signIn = getAuthToken(serverUrl) || getGuestSessionId(serverUrl) ? currentSignInId(serverUrl) : undefined;
	sessionGenerations.set(server, (sessionGenerations.get(server) ?? 0) + 1);
	clearAuthToken(serverUrl);
	clearGuestSessionId(serverUrl);
	setTemporaryGuestSession(false, serverUrl);
	setGuestLeavesForGood(false, serverUrl);
	if (browser) {
		// Unscoped session keys from older clients must not hydrate into a new
		// address after logout or a private tunnel's proxy-port change.
		safeSessionSet(LEGACY_SCOPED_SESSION_AUTH_TOKEN_KEY, null);
		safeSessionSet(LEGACY_SCOPED_SESSION_GUEST_SESSION_ID_KEY, null);
	}
	// The refresh token is part of the session: logout must kill it too,
	// or a 30-day refresh token survives in sessionStorage after "logout".
	clearRefreshToken(serverUrl);
	for (const listener of sessionClearListeners) {
		try { listener(server, signIn); }
		catch { console.error('Session memory cleanup failed'); }
	}
}
