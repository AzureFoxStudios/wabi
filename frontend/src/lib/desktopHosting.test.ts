// REAL BUG. An account made on the hosting or the invitation page was remembered without its refresh
// token: whoever closed the browser or the app for longer than 15 minutes had to sign in again.
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let inApp = false;
mock.module('./tauri-platform', () => ({ isTauriRuntime: () => inApp, isDesktopTauri: () => inApp }));
let nativeCall: (command: string) => Promise<unknown> = async () => null;
mock.module('@tauri-apps/api/core', () => ({ invoke: (command: string) => nativeCall(command) }));
mock.module('./tunnelDoor', () => ({ forgetTunnelAddress: () => {} }));
const ended: unknown[] = [];
mock.module('./endServerSignIn', () => ({ endSignInOnServer: async (...what: unknown[]) => { ended.push(what); return 'ended'; } }));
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
const location = { origin: 'http://192.168.1.23:3001', hostname: '192.168.1.23', protocol: 'http:', port: '3001', assign: (to: string) => void gone.push(to), replace: (to: string) => void gone.push(`instead ${to}`) };
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', { value: { location }, configurable: true });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
const { leaveCommunityAccount, openCommunity, useCommunityAccount } = await import('./desktopHosting');
const { getRefreshToken } = await import('./api/authRefresh');
const { getAuthToken, getStoredUsername, isTemporaryGuestSession, setAuthToken, setTemporaryGuestSession } = await import('./authSession');

const server = 'http://192.168.1.23:3001';
const account = { accessToken: 'access', refreshToken: 'refresh', user: { id: 7, username: 'Mia' } };
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); named.length = gone.length = ended.length = 0; inApp = false; });

test('a new account is still signed in after the browser was closed', () => {
	useCommunityAccount(server, account, 'Kitchen table');
	expect(named).toEqual([{ url: server, username: 'Mia', dbUserId: 7 }, [server, 'Kitchen table']]);
	sessionStorage.clear(); // the phone closed the page
	expect(getAuthToken(server)).toBe('access');
	expect(getRefreshToken(server)).toBe('refresh');
});

// REAL BUG. The mark of a guest's visit stayed in the tab, and the first page then threw the new account out.
test('a guest who takes an account in the same tab stays signed in', () => {
	setAuthToken('guest token', server);
	setTemporaryGuestSession(true, server);
	useCommunityAccount(server, account);
	expect(isTemporaryGuestSession(server)).toBe(false);
	expect(getAuthToken(server)).toBe('access');
	expect(ended).toEqual([[server, 'guest token']]);
});

test('somebody else on the same device does not come in as the one before', () => {
	useCommunityAccount(server, account);
	expect(ended).toEqual([]);
	leaveCommunityAccount(server);
	expect([getAuthToken(server), getRefreshToken(server), getStoredUsername(server)]).toEqual([null, null, null]);
	expect(ended).toEqual([[server, 'access']]);
	leaveCommunityAccount(server); // nobody is signed in any more
	expect(ended).toHaveLength(1);
});

test('whoever has joined does not come back to the invitation', async () => {
	await openCommunity(server, true);
	expect(gone).toEqual(['instead /']);
});

test('a community opens on the first page, where the sign-in is picked up', async () => {
	await openCommunity(server);
	expect(gone).toEqual(['/']);
});

test('the app leaves the page when the system has stored the new sign-in, not before', async () => {
	inApp = true; Object.assign(window, { __TAURI_INTERNALS__: {} });
	let stored = () => {}; let asked = () => {};
	const storing = new Promise<void>((resolve) => { stored = resolve; }); const wasAsked = new Promise<void>((resolve) => { asked = resolve; });
	nativeCall = async (command) => { if (command === 'secure_auth_set') { asked(); await storing; } };
	useCommunityAccount(server, account);
	const opened = openCommunity(server);
	await wasAsked; await new Promise((resolve) => setTimeout(resolve, 20));
	expect(gone).toEqual([]);
	stored(); await opened;
	expect(gone).toEqual(['/']);
	Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
});
