// REAL BUG. An account made on the hosting or the invitation page was remembered without its refresh
// token: whoever closed the browser or the app for longer than 15 minutes had to sign in again.
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('./tauri-platform', () => ({ isTauriRuntime: () => false, isDesktopTauri: () => false }));
mock.module('./tunnelDoor', () => ({ forgetTunnelAddress: () => {} }));
const named: unknown[] = [];
mock.module('./savedServerActions', () => ({
	recordSuccessfulServerConnection: (entry: unknown) => void named.push(entry),
	renameLocalSavedServer: (server: string, name: string) => void named.push([server, name])
}));
function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return { get length() { return values.size; }, clear() { values.clear(); },
		getItem(key) { return values.get(key) ?? null; }, key(i) { return [...values.keys()][i] ?? null; },
		removeItem(key) { values.delete(key); }, setItem(key, value) { values.set(key, value); } };
}
const gone: string[] = [];
const location = { origin: 'http://192.168.1.23:3001', hostname: '192.168.1.23', protocol: 'http:', port: '3001', assign: (to: string) => void gone.push(to) };
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', { value: { location }, configurable: true });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
const { openCommunity, useCommunityAccount } = await import('./desktopHosting');
const { getRefreshToken } = await import('./api/authRefresh');
const { getAuthToken } = await import('./authSession');

const server = 'http://192.168.1.23:3001';
const account = { accessToken: 'access', refreshToken: 'refresh', user: { id: 7, username: 'Mia' } };
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); named.length = gone.length = 0; });

test('a new account is still signed in after the browser was closed', () => {
	useCommunityAccount(server, account, 'Kitchen table');
	expect(named).toEqual([{ url: server, username: 'Mia', dbUserId: 7 }, [server, 'Kitchen table']]);
	sessionStorage.clear(); // the phone closed the page
	expect(getAuthToken(server)).toBe('access');
	expect(getRefreshToken(server)).toBe('refresh');
});

test('a community opens on the first page, where the sign-in is picked up', async () => {
	await openCommunity(server);
	expect(gone).toEqual(['/']);
});
