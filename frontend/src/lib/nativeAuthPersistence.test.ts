import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('./tauri-platform', () => ({ isTauriRuntime: () => true }));
let nativeCall: (command: string, args: Record<string, unknown>) => Promise<unknown> = async () => null;
mock.module('@tauri-apps/api/core', () => ({ invoke: (command: string, args: Record<string, unknown>) => nativeCall(command, args) }));
function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return { get length() { return values.size; }, clear() { values.clear(); },
		getItem(key) { return values.get(key) ?? null; }, key(i) { return [...values.keys()][i] ?? null; },
		removeItem(key) { values.delete(key); }, setItem(key, value) { values.set(key, value); } };
}
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', { value: { __TAURI_INTERNALS__: {}, location: { origin: 'https://tauri.localhost', hostname: 'tauri.localhost', protocol: 'https:', port: '' } }, configurable: true });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
const { clearAuthSession, getAuthToken, persistRememberedAuthAfterRefresh, setAuthToken, setPersistentAuthToken, setGuestSessionId, setTemporaryGuestSession, isTemporaryGuestSession } = await import('./authSession');
const { getRefreshToken, setRefreshToken, tryRefresh } = await import('./api/authRefresh');
const { hydrateNativePersistentAuthToken } = await import('./nativeAuthPersistence');
const { nativeAuthQueue } = await import('./nativeAuthQueue');
const scope = 'https://mobile.example';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; }

beforeEach(() => { nativeCall = async () => null; localStorage.clear(); sessionStorage.clear(); });

test('bootstrap completion cannot restore credentials after logout and a guest visit', async () => {
	const read = deferred<unknown>(); const entered = deferred<void>(); const deleted = deferred<void>();
	nativeCall = async command => { if (command === 'secure_auth_get') { entered.resolve(); return read.promise; } if (command === 'secure_auth_delete') deleted.resolve(); return null; };
	const bootstrap = hydrateNativePersistentAuthToken(scope); await entered.promise;
	clearAuthSession(scope); setGuestSessionId('guest', scope); setTemporaryGuestSession(true, scope);
	read.resolve({ accessToken: 'retired-access', refreshToken: 'retired-refresh' });
	await bootstrap; await deleted.promise;
	expect(getAuthToken(scope)).toBeNull(); expect(getRefreshToken(scope)).toBeNull();
	expect(isTemporaryGuestSession(scope)).toBe(true);
});

test('whether a tab is a guest\'s is what its token says; without a token it is what the tab was', () => {
	const token = (claims: object) => `x.${btoa(JSON.stringify(claims))}.y`;
	clearAuthSession(scope); setTemporaryGuestSession(true, scope);
	setAuthToken(token({ sub: '9', is_guest: true }), scope);
	expect(isTemporaryGuestSession(scope)).toBe(true);
	// Another tab kept the place, and this one goes on with the member's token.
	setAuthToken(token({ sub: '9', is_guest: false }), scope);
	expect(isTemporaryGuestSession(scope)).toBe(false);
	setAuthToken(null, scope);
	expect(isTemporaryGuestSession(scope)).toBe(true);
	clearAuthSession(scope);
	expect(isTemporaryGuestSession(scope)).toBe(false);
});

test('in-flight keyring write settles before logout deletion', async () => {
	const write = deferred<unknown>(); const entered = deferred<void>(); const deleted = deferred<void>(); const calls: string[] = [];
	nativeCall = async command => { calls.push(command); if (command === 'secure_auth_set') { entered.resolve(); return write.promise; } if (command === 'secure_auth_delete') deleted.resolve(); return null; };
	setAuthToken('old-access', scope); setRefreshToken('old-refresh', scope); setPersistentAuthToken('old-access', scope);
	await entered.promise; clearAuthSession(scope); expect(calls).toEqual(['secure_auth_set']);
	write.resolve(null); await deleted.promise;
	expect(calls).toEqual(['secure_auth_set', 'secure_auth_delete']);
	expect(getAuthToken(scope)).toBeNull(); expect(getRefreshToken(scope)).toBeNull();
});

test('bootstrap never overwrites a newer account login', async () => {
	const read = deferred<unknown>(); const entered = deferred<void>();
	nativeCall = async command => { if (command === 'secure_auth_get') { entered.resolve(); return read.promise; } return null; };
	const bootstrap = hydrateNativePersistentAuthToken(scope); await entered.promise;
	setAuthToken('new-account', scope); setRefreshToken('new-refresh', scope);
	read.resolve({ accessToken: 'old-account', refreshToken: 'old-refresh' }); await bootstrap;
	expect(getAuthToken(scope)).toBe('new-account'); expect(getRefreshToken(scope)).toBe('new-refresh');
});

test('remembered refresh rotation persists the pair to its original Authority', async () => {
	const writes: Array<Record<string, unknown>> = []; const rotated = deferred<void>();
	nativeCall = async (command, args) => {
		if (command === 'secure_auth_get') return { accessToken: 'access-1', refreshToken: 'refresh-1' };
		if (command === 'secure_auth_set') { writes.push(args); rotated.resolve(); }
		return null;
	};
	await hydrateNativePersistentAuthToken(scope);
	const previousFetch = globalThis.fetch;
	globalThis.fetch = mock(async (input, init) => {
		expect(input).toBe(`${scope}/api/auth/refresh`);
		expect(JSON.parse(String(init?.body))).toEqual({ refreshToken: 'refresh-1' });
		return new Response(JSON.stringify({ accessToken: 'access-2', refreshToken: 'refresh-2' }), { status: 200 });
	}) as unknown as typeof fetch;
	try { expect(await tryRefresh(scope)).toBe(true); await rotated.promise; }
	finally { globalThis.fetch = previousFetch; }
	expect(writes).toEqual([{ serverScope: scope, accessToken: 'access-2', refreshToken: 'refresh-2' }]);
	expect(localStorage.getItem(`wabi_persisted_auth_token:${encodeURIComponent(scope)}`)).toBeNull();
});

// REAL BUG. The page is loaded again with every change of server. After that the app no longer knew
// that this sign-in is a remembered one, kept no renewal, and the next start of the app found a
// refresh token that had been used: signed out, on every device of that sign-in.
/** A token that names its sign-in, as the server makes them. */
const tokenOf = (signIn: string, turn: number, sub = 1) => `h.${btoa(JSON.stringify({ sub, jti: `${signIn}.${turn}` })).replace(/=+$/, '')}.s`;
async function afterAReload(server: string, session: [string, string], stored: [string, string]) {
	const writes: unknown[] = [];
	nativeCall = async (command, args) => {
		if (command === 'secure_auth_get') return { accessToken: stored[0], refreshToken: stored[1] };
		if (command === 'secure_auth_set') writes.push([args.accessToken, args.refreshToken]);
		return null;
	};
	setAuthToken(session[0], server); setRefreshToken(session[1], server); // what a reload leaves
	await hydrateNativePersistentAuthToken(server);
	await nativeAuthQueue.settled(server);
	const before = writes.splice(0);
	const previousFetch = globalThis.fetch;
	globalThis.fetch = (async () => Response.json({ accessToken: 'renewed', refreshToken: 'refresh-9' })) as unknown as typeof fetch;
	try { expect(await tryRefresh(server)).toBe(true); } finally { globalThis.fetch = previousFetch; }
	await nativeAuthQueue.settled(server);
	expect(getAuthToken(server)).toBe('renewed');
	return { before, renewal: writes };
}
test('after a reload, what the remembered sign-in is renewed to still reaches the store', async () => {
	expect(await afterAReload('https://same.example', [tokenOf('a', 1), 'refresh-1'], [tokenOf('a', 1), 'refresh-1']))
		.toEqual({ before: [], renewal: [['renewed', 'refresh-9']] });
});
test('a pair that was renewed without the store knowing is put there at the next load', async () => {
	expect(await afterAReload('https://newer.example', [tokenOf('a', 2), 'refresh-2'], [tokenOf('a', 1), 'refresh-1']))
		.toEqual({ before: [[tokenOf('a', 2), 'refresh-2']], renewal: [['renewed', 'refresh-9']] });
});
test('a second sign-in that was not to be remembered stays out of the store', async () => {
	expect(await afterAReload('https://other.example', [tokenOf('b', 1), 'refresh-b'], [tokenOf('a', 1), 'refresh-1']))
		.toEqual({ before: [], renewal: [] });
});

test('a sign-in lent from another address of the community leaves the stored refresh token alone', async () => {
	const server = 'https://second-address.example';
	const old = (turn: number) => `h.${btoa(JSON.stringify({ sub: 1, exp: turn })).replace(/=+$/, '')}.s`; // from before sign-ins had a name
	const calls: string[] = [];
	nativeCall = async (command) => { calls.push(command); return command === 'secure_auth_get' ? { accessToken: old(1), refreshToken: 'refresh-1' } : null; };
	setAuthToken(old(2), server); // and no refresh token
	await hydrateNativePersistentAuthToken(server);
	await nativeAuthQueue.settled(server);
	expect(calls).toEqual(['secure_auth_get']);
});

// REAL BUG. Saved servers that are not open are renewed as well, to ask them for friend requests. Only
// the open one had been compared with the store: whoever closed the app in B was signed out of A.
async function renewTwice(server: string, read: () => unknown) {
	const calls: unknown[] = []; const asked = deferred<void>();
	nativeCall = async (command, args) => {
		calls.push(command === 'secure_auth_set' ? [args.accessToken, args.refreshToken] : command);
		if (command === 'secure_auth_get') { asked.resolve(); return read(); }
		return null;
	};
	setAuthToken(tokenOf('a', 1), server); setRefreshToken('refresh-1', server);
	const previousFetch = globalThis.fetch;
	try {
		for (const turn of [2, 3]) {
			globalThis.fetch = (async () => Response.json({ accessToken: tokenOf('a', turn), refreshToken: `refresh-${turn}` })) as unknown as typeof fetch;
			expect(await tryRefresh(server)).toBe(true);
			await asked.promise;
			for (let i = 0; i < 5; i++) { await nativeAuthQueue.settled(server); await new Promise((resolve) => setTimeout(resolve, 0)); }
		}
	} finally { globalThis.fetch = previousFetch; }
	return calls;
}
test('a remembered server that is not the open one is renewed into the store too', async () => {
	expect(await renewTwice('https://saved.example', () => ({ accessToken: tokenOf('a', 1), refreshToken: 'refresh-1' })))
		.toEqual(['secure_auth_get', [tokenOf('a', 2), 'refresh-2'], [tokenOf('a', 3), 'refresh-3']]);
});
test('the store is asked once about a sign-in that was not to be remembered, and gets nothing', async () => {
	expect(await renewTwice('https://not-remembered.example', () => null)).toEqual(['secure_auth_get']);
});
test('a locked store that is not opened is asked once, not with every renewal', async () => {
	expect(await renewTwice('https://locked.example', () => { throw new Error('locked'); })).toEqual(['secure_auth_get']);
});
test('a sign-out right after a renewal is not undone by it', async () => {
	const server = 'https://left.example'; const calls: string[] = []; const deleted = deferred<void>();
	nativeCall = async (command) => {
		calls.push(command);
		if (command === 'secure_auth_delete') deleted.resolve();
		return command === 'secure_auth_get' ? { accessToken: tokenOf('a', 1), refreshToken: 'refresh-1' } : null;
	};
	setAuthToken(tokenOf('a', 2), server); setRefreshToken('refresh-2', server);
	persistRememberedAuthAfterRefresh(server);
	clearAuthSession(server);
	await deleted.promise;
	for (let i = 0; i < 5; i++) { await nativeAuthQueue.settled(server); await new Promise((resolve) => setTimeout(resolve, 0)); }
	expect(calls).toEqual(['secure_auth_delete']);
	expect(getAuthToken(server)).toBeNull(); expect(getRefreshToken(server)).toBeNull();
});

test('session cleanup retains the temporary guest cleanup', async () => {
	const deleted = deferred<void>(); nativeCall = async command => { if (command === 'secure_auth_delete') deleted.resolve(); return null; };
	setTemporaryGuestSession(true, scope); clearAuthSession(scope); await deleted.promise;
	expect(isTemporaryGuestSession(scope)).toBe(false);
});
