import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('./tauri-platform', () => ({ isTauriRuntime: () => false }));
function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return { get length() { return values.size; }, clear() { values.clear(); },
		getItem(key) { return values.get(key) ?? null; }, key(i) { return [...values.keys()][i] ?? null; },
		removeItem(key) { values.delete(key); }, setItem(key, value) { values.set(key, value); } };
}
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', { value: { location: { origin: 'https://wabi.example', hostname: 'wabi.example', protocol: 'https:', port: '' } }, configurable: true });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
const { clearAuthSession, getAuthToken, setAuthToken, setPersistentAuthToken, getPersistedRefreshToken, adoptIdentityFromToken, browserRemembersSignIn, clearStoredIdentity, getStoredDbUserId, getStoredUsername, guestLeavesForGood, onAuthSessionCleared, setGuestLeavesForGood, setStoredDbUserId, setStoredUsername } = await import('./authSession');
const { getRefreshToken, placeWasKept, setRefreshToken, tryRefresh, ensureFreshAccessToken, accessTokenExpiresInMs } = await import('./api/authRefresh');
const scope = 'https://wabi.example';
const key = (prefix: string) => `${prefix}${encodeURIComponent(scope)}`;

function jwt(expSecondsFromNow: number): string {
	const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
	return `${part({ alg: 'none' })}.${part({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}
/** A PWA the OS killed: memory and sessionStorage are gone, localStorage survives. */
function killApp() { sessionStorage.clear(); }
function login(rememberMe: boolean, access = jwt(900), refresh = 'refresh-1') {
	setAuthToken(access, scope); setRefreshToken(refresh, scope); setPersistentAuthToken(rememberMe ? access : null, scope);
}
function stubRefresh(handler: (body: { refreshToken: string }) => Response | Promise<Response>) {
	const previous = globalThis.fetch; const calls: string[] = [];
	globalThis.fetch = mock(async (input, init) => {
		calls.push(String(input));
		return handler(JSON.parse(String(init?.body)));
	}) as unknown as typeof fetch;
	return { calls, restore: () => { globalThis.fetch = previous; } };
}
const pair = (accessToken: string, refreshToken: string) => new Response(JSON.stringify({ accessToken, refreshToken }), { status: 200 });

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

test('remember me keeps the refresh token so a killed PWA can renew', () => {
	const access = jwt(900); login(true, access, 'refresh-1');
	expect(localStorage.getItem(key('wabi_persisted_refresh_token:'))).toBe('refresh-1');
	killApp();
	expect(getAuthToken(scope)).toBe(access);
	expect(getRefreshToken(scope)).toBe('refresh-1');
});

test('without remember me nothing survives the app being killed', () => {
	login(false);
	expect(localStorage.getItem(key('wabi_persisted_refresh_token:'))).toBeNull();
	killApp();
	expect(getAuthToken(scope)).toBeNull();
	expect(getRefreshToken(scope)).toBeNull();
});

test('a killed PWA with an expired access token refreshes and rotates the remembered pair', async () => {
	login(true, jwt(-600), 'refresh-1'); killApp();
	const server = stubRefresh(({ refreshToken }) => {
		expect(refreshToken).toBe('refresh-1');
		return pair('access-2', 'refresh-2');
	});
	try { expect(await ensureFreshAccessToken(scope)).toBe(true); } finally { server.restore(); }
	expect(server.calls).toEqual([`${scope}/api/auth/refresh`]);
	expect(getAuthToken(scope)).toBe('access-2');
	expect(getRefreshToken(scope)).toBe('refresh-2');
	// The next kill must find the rotated pair, not the burned one.
	killApp();
	expect(getPersistedRefreshToken(scope)).toBe('refresh-2');
	expect(getAuthToken(scope)).toBe('access-2');
});

test('a still-valid access token is not refreshed', async () => {
	login(true, jwt(900)); killApp();
	const server = stubRefresh(() => pair('unused', 'unused'));
	try { expect(await ensureFreshAccessToken(scope)).toBe(true); } finally { server.restore(); }
	expect(server.calls).toEqual([]);
});

test('a token inside the renewal window is refreshed ahead of use', async () => {
	login(true, jwt(90), 'refresh-1');
	const server = stubRefresh(() => pair('access-2', 'refresh-2'));
	try { expect(await ensureFreshAccessToken(scope, { skewMs: 3 * 60_000 })).toBe(true); } finally { server.restore(); }
	expect(server.calls.length).toBe(1);
	expect(getAuthToken(scope)).toBe('access-2');
});

test('being offline keeps the whole remembered session', async () => {
	login(true, jwt(-600), 'refresh-1'); killApp();
	const previous = globalThis.fetch;
	globalThis.fetch = mock(async () => { throw new TypeError('network down'); }) as unknown as typeof fetch;
	try { expect(await ensureFreshAccessToken(scope)).toBe(false); } finally { globalThis.fetch = previous; }
	expect(getPersistedRefreshToken(scope)).toBe('refresh-1');
	expect(getAuthToken(scope)).not.toBeNull();
});

test('a rejected refresh token ends the remembered session everywhere', async () => {
	login(true, jwt(-600), 'refresh-1'); killApp();
	const server = stubRefresh(() => new Response('{}', { status: 401 }));
	try { expect(await tryRefresh(scope)).toBe(false); } finally { server.restore(); }
	expect(localStorage.getItem(key('wabi_persisted_auth_token:'))).toBeNull();
	expect(localStorage.getItem(key('wabi_persisted_refresh_token:'))).toBeNull();
	expect(getRefreshToken(scope)).toBeNull();
});

test('a tab holding a used refresh token adopts the pair another tab rotated', async () => {
	login(true, jwt(-600), 'refresh-1');
	// Another tab refreshed: localStorage moved on, this tab's session copy did not.
	const rotated = jwt(900);
	localStorage.setItem(key('wabi_persisted_auth_token:'), rotated);
	localStorage.setItem(key('wabi_persisted_refresh_token:'), 'refresh-2');
	const server = stubRefresh(() => new Response('{}', { status: 401 }));
	try { expect(await tryRefresh(scope)).toBe(true); } finally { server.restore(); }
	expect(server.calls).toEqual([]);
	expect(getAuthToken(scope)).toBe(rotated);
	expect(getRefreshToken(scope)).toBe('refresh-2');
});

test('an adopted pair that is itself expired is refreshed with the newer token', async () => {
	login(true, jwt(-600), 'refresh-1');
	localStorage.setItem(key('wabi_persisted_auth_token:'), jwt(-60));
	localStorage.setItem(key('wabi_persisted_refresh_token:'), 'refresh-2');
	const server = stubRefresh(({ refreshToken }) => {
		expect(refreshToken).toBe('refresh-2');
		return pair('access-3', 'refresh-3');
	});
	try { expect(await tryRefresh(scope)).toBe(true); } finally { server.restore(); }
	expect(server.calls.length).toBe(1);
	expect(getAuthToken(scope)).toBe('access-3');
	expect(getPersistedRefreshToken(scope)).toBe('refresh-3');
});

test('logout removes the remembered pair', () => {
	login(true); clearAuthSession(scope); killApp();
	expect(localStorage.getItem(key('wabi_persisted_auth_token:'))).toBeNull();
	expect(localStorage.getItem(key('wabi_persisted_refresh_token:'))).toBeNull();
	expect(getRefreshToken(scope)).toBeNull();
});

test('an orphaned remembered refresh token is ignored', () => {
	localStorage.setItem(key('wabi_persisted_refresh_token:'), 'orphan');
	expect(getPersistedRefreshToken(scope)).toBeNull();
	expect(getRefreshToken(scope)).toBeNull();
});

test('token expiry is read from the JWT without trusting anything else', () => {
	const now = Date.now();
	expect(accessTokenExpiresInMs(jwt(60), now)).toBeGreaterThan(50_000);
	expect(accessTokenExpiresInMs(jwt(-60), now)).toBeLessThan(0);
	expect(accessTokenExpiresInMs('not-a-jwt', now)).toBeNull();
	expect(accessTokenExpiresInMs(null, now)).toBeNull();
});

// Two people in one browser: tabs share localStorage, each tab has its own sessionStorage.
const signInOf = (person: number, signIn: string, token = 'x') => {
	const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
	return `${part({ alg: 'none' })}.${part({ sub: String(person), username: `person${person}`, jti: `${signIn}.${token}`, exp: Math.floor(Date.now() / 1000) + 900 })}.sig`;
};
function twoPeople() {
	// Anna is remembered; Bert signed in for this tab only.
	const anna = signInOf(1, 'anna'), bert = signInOf(2, 'bert');
	login(true, anna, 'anna-refresh');
	setStoredDbUserId(1, scope); setStoredUsername('anna', scope);
	const annaTab = new Map(['wabi_auth_token:', 'wabi_refresh_token:'].map((name) => [key(name), sessionStorage.getItem(key(name))!]));
	sessionStorage.clear();
	setAuthToken(bert, scope); setRefreshToken('bert-refresh', scope);
	return { anna, bert, annaTab: () => { sessionStorage.clear(); for (const [name, value] of annaTab) sessionStorage.setItem(name, value); } };
}

test('a renewal never takes over what the browser remembers of somebody else', async () => {
	const { anna } = twoPeople();
	const renewed = signInOf(2, 'bert', 'y');
	const server = stubRefresh(({ refreshToken }) => {
		expect(refreshToken).toBe('bert-refresh');
		return pair(renewed, 'bert-refresh-2');
	});
	try {
		expect(await tryRefresh(scope)).toBe(true);
	} finally { server.restore(); }
	expect(getAuthToken(scope)).toBe(renewed);
	expect(getRefreshToken(scope)).toBe('bert-refresh-2');
	expect(localStorage.getItem(key('wabi_persisted_auth_token:'))).toBe(anna);
	expect(localStorage.getItem(key('wabi_persisted_refresh_token:'))).toBe('anna-refresh');
});

test('signing out forgets only one’s own sign-in, and the tab does not become the other person', () => {
	const { anna, annaTab } = twoPeople();
	clearAuthSession(scope); clearStoredIdentity(scope);
	expect(getAuthToken(scope)).toBeNull();
	expect(getRefreshToken(scope)).toBeNull();
	expect(browserRemembersSignIn(scope)).toBe(true);
	expect([getStoredDbUserId(scope), getStoredUsername(scope)]).toEqual([1, 'anna']);
	killApp(); // a new tab opens as Anna, as before
	expect(getAuthToken(scope)).toBe(anna);
	annaTab();
	clearAuthSession(scope); clearStoredIdentity(scope);
	expect(browserRemembersSignIn(scope)).toBe(false);
	expect([getStoredDbUserId(scope), getStoredUsername(scope)]).toEqual([null, null]);
});

test('a tab without a refresh token does not borrow the remembered one', () => {
	twoPeople(); setRefreshToken(null, scope);
	expect(getRefreshToken(scope)).toBeNull();
});

test('listeners learn whose sign-in ended, and that a tab without one ended nothing', () => {
	twoPeople();
	const heard: unknown[] = [];
	const stop = onAuthSessionCleared((_server, signIn) => heard.push(signIn));
	clearAuthSession(scope); clearAuthSession(scope); stop();
	expect(heard).toEqual(['bert', undefined]);
});

test('a reloaded tab takes its name from its own token, not from whoever signed in last', () => {
	twoPeople();
	adoptIdentityFromToken(scope);
	expect([getStoredDbUserId(scope), getStoredUsername(scope)]).toEqual([2, 'person2']);
	setStoredUsername('renamed', scope); // the stored name of the same person is newer than the token's
	adoptIdentityFromToken(scope);
	expect(getStoredUsername(scope)).toBe('renamed');
});

const KEPT = () => Response.json({ error: 'This place is kept already. Sign in with your password' }, { status: 401 });

test('another window kept the place of this guest: this one goes on as the member, a moment later', async () => {
	login(true, jwt(900), 'guest-1');
	const member = jwt(900);
	const stub = stubRefresh(() => {
		// The other window has its answer only after the server has ended the guest's sign-in.
		setTimeout(() => {
			localStorage.setItem(key('wabi_persisted_auth_token:'), member);
			localStorage.setItem(key('wabi_persisted_refresh_token:'), 'member-1');
		}, 300);
		return KEPT();
	});
	try {
		expect(await tryRefresh(scope)).toBe(true);
		expect([getAuthToken(scope), getRefreshToken(scope)]).toEqual([member, 'member-1']);
		expect(placeWasKept(scope)).toBe(false);
	} finally { stub.restore(); }
});

test('the place was kept and this browser does not hold the sign-in: it says so until somebody signs in', async () => {
	login(false, jwt(900), 'guest-1');
	const stub = stubRefresh(KEPT);
	try {
		expect(await tryRefresh(scope)).toBe(false);
		expect(placeWasKept(scope)).toBe(true);
		expect(getAuthToken(scope)).toBeNull();
		login(false, jwt(900), 'member-1');
		expect(placeWasKept(scope)).toBe(false);
	} finally { stub.restore(); }
}, 15_000);

test('a guest whose server deletes them on leaving is remembered as such, until the sign-in ends', () => {
	login(true);
	setGuestLeavesForGood(true, scope);
	expect([guestLeavesForGood(scope), guestLeavesForGood('https://other.example')]).toEqual([true, false]);
	clearAuthSession(scope);
	expect(guestLeavesForGood(scope)).toBe(false);
});
