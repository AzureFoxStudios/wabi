import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));

function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return {
		get length() { return values.size; },
		clear() { values.clear(); },
		getItem(key: string) { return values.get(key) ?? null; },
		key(index: number) { return [...values.keys()][index] ?? null; },
		removeItem(key: string) { values.delete(key); },
		setItem(key: string, value: string) { values.set(key, value); }
	};
}

Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', {
	value: { location: { origin: 'https://app.example', hostname: 'app.example', port: '', protocol: 'https:' } },
	configurable: true
});
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });

const running = { ...await import('./serverUrl') };
const { getConfiguredServerUrl, setConfiguredServerUrl } = running;
const { areTunnelAndUsualAddress, hasWayBack, isCurrentTailcatProxy, isPlaceOfItsOwn, rememberTailcatConnection, recoverStoppedTailcatConnection, rememberNextServer, restoreTailcatConnection } =
	await import('./tailcatConnection');
/** The app starts again: a window decides its server once, and the last one's choice for itself is gone. */
async function restarted() {
	sessionStorage.clear();
	const fresh = await import(`./serverUrl?start=${crypto.randomUUID()}`) as typeof import('./serverUrl');
	mock.module('./serverUrl', () => fresh);
	return { ...fresh, ...await import(`./tailcatConnection?start=${crypto.randomUUID()}`) as typeof import('./tailcatConnection') };
}
const { clearAuthSession, getAuthToken } = await import('./authSession');

beforeEach(() => {
	mock.module('./serverUrl', () => running);
	localStorage.clear();
	sessionStorage.clear();
	setConfiguredServerUrl('https://site-a.example', true);
});

test('a place that is reached this way only has nothing to go back to', () => {
	const tunnel = { connected: true, proxyPort: 21001 };
	// Joined with an invitation from another house.
	setConfiguredServerUrl('http://127.0.0.1:21001', true);
	expect([isPlaceOfItsOwn(tunnel), hasWayBack(tunnel)]).toEqual([true, false]);
	expect(isPlaceOfItsOwn({ connected: false, proxyPort: 21001 })).toBe(false);
	// Gone on to another server while that one stays open behind it.
	setConfiguredServerUrl('https://site-a.example', true);
	expect([isPlaceOfItsOwn(tunnel), hasWayBack(tunnel)]).toEqual([false, false]);
	// Connected by hand under Settings: the address before it is known.
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:21001');
	setConfiguredServerUrl('http://127.0.0.1:21001', false);
	expect([isPlaceOfItsOwn(tunnel), hasWayBack(tunnel)]).toEqual([false, true]);
	for (const none of [null, { connected: false, proxyPort: null }]) expect([isPlaceOfItsOwn(none), hasWayBack(none)]).toEqual([false, false]);
});

test('a stopped tunnel restores the remembered server before account bootstrap', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41001');
	setConfiguredServerUrl('http://127.0.0.1:41001', false);
	expect(await recoverStoppedTailcatConnection(async () => ({ connected: false, proxyPort: null }))).toBe(true);
	expect(getConfiguredServerUrl()).toBe('https://site-a.example');
	expect(localStorage.getItem('wabi.tailcat.proxyUrl')).toBeNull();
	expect(localStorage.getItem('wabi.nextWindow.remember')).toBe('true');
});

test('the tunnel and the address before it are the same community, and nothing else is', () => {
	const [usual, tunnel] = ['https://site-a.example', 'http://127.0.0.1:41001'];
	expect(areTunnelAndUsualAddress(tunnel, usual)).toBe(false);
	rememberTailcatConnection(usual, tunnel);
	expect([areTunnelAndUsualAddress(tunnel, usual), areTunnelAndUsualAddress(usual, tunnel)]).toEqual([true, true]);
	for (const [one, other] of [[tunnel, 'https://b.example'], ['https://b.example', usual], ['http://127.0.0.1:41002', usual], [usual, usual], [tunnel, tunnel]]) {
		expect(areTunnelAndUsualAddress(one, other)).toBe(false);
	}
});

test('a live matching tunnel keeps its proxy address', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41002');
	setConfiguredServerUrl('http://127.0.0.1:41002', false);
	expect(isCurrentTailcatProxy()).toBe(true);
	expect(await recoverStoppedTailcatConnection(async () => ({ connected: true, proxyPort: 41002 }))).toBe(false);
	expect(getConfiguredServerUrl()).toBe('http://127.0.0.1:41002');
	expect(restoreTailcatConnection()).toBe(true);
	expect(getConfiguredServerUrl()).toBe('https://site-a.example');
	expect(isCurrentTailcatProxy()).toBe(false);
});

test('a desktop restart restores the previous address when session storage vanished', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41005');
	setConfiguredServerUrl('http://127.0.0.1:41005', false);
	const app = await restarted();
	expect(app.getConfiguredServerUrl()).toBeNull();
	expect(await app.recoverStoppedTailcatConnection(async () => ({ connected: false, proxyPort: null }))).toBe(true);
	expect(app.getConfiguredServerUrl()).toBe('https://site-a.example');
});

test('a live tunnel restores its proxy address when session storage vanished', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41006');
	setConfiguredServerUrl('http://127.0.0.1:41006', false);
	const app = await restarted();
	expect(await app.recoverStoppedTailcatConnection(async () => ({ connected: true, proxyPort: 41006 }))).toBe(true);
	expect(app.getConfiguredServerUrl()).toBe('http://127.0.0.1:41006');
});

test('a stale marker cannot move a different selected server', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41003');
	setConfiguredServerUrl('https://site-b.example', true);
	expect(await recoverStoppedTailcatConnection(async () => ({ connected: false, proxyPort: null }))).toBe(false);
	expect(getConfiguredServerUrl()).toBe('https://site-b.example');
	expect(restoreTailcatConnection()).toBe(true);
	expect(getConfiguredServerUrl()).toBe('https://site-b.example');
	expect(() => rememberTailcatConnection('https://site-a.example', 'http://evil.example')).toThrow();
});

test('whoever goes to another server from private access starts there next time', async () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41007');
	setConfiguredServerUrl('http://127.0.0.1:41007', false);
	expect(rememberNextServer()).toBe(true);
	setConfiguredServerUrl('https://site-b.example', rememberNextServer());
	const app = await restarted();
	expect(app.getConfiguredServerUrl()).toBe('https://site-b.example');
	expect(await app.recoverStoppedTailcatConnection(async () => ({ connected: false, proxyPort: null }))).toBe(false);
});

test('turning private access off on another server makes that one the start again', () => {
	rememberTailcatConnection('https://site-a.example', 'http://127.0.0.1:41008');
	setConfiguredServerUrl('https://site-b.example', false);
	expect(restoreTailcatConnection()).toBe(true);
	expect(getConfiguredServerUrl()).toBe('https://site-b.example');
	expect(localStorage.getItem('wabi.nextWindow.serverUrl')).toBe('https://site-b.example');
	expect(localStorage.getItem('wabi.tailcat.proxyUrl')).toBeNull();
});

test('a reused proxy port cannot inherit a legacy unscoped bearer token', () => {
	sessionStorage.setItem('wabi_auth_token', 'old-token');
	clearAuthSession('http://127.0.0.1:41004');
	expect(sessionStorage.getItem('wabi_auth_token')).toBeNull();
	expect(getAuthToken('http://127.0.0.1:41004')).toBeNull();
});
