import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const memory = () => {
	const values = new Map<string, string>();
	return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) };
};
const heard: ((event: { key: string }) => void)[] = [];
Object.assign(globalThis, { localStorage: memory(), sessionStorage: memory(), document: {}, window: { location: { hostname: 'a.test', protocol: 'https:' }, addEventListener: (_: string, listener: (event: { key: string }) => void) => void heard.push(listener) } });
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let server = 'https://a.test';
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: server }) }));
localStorage.setItem('wabi.dm.readableByDefault', '1');

const { clearAuthSession, setAuthToken } = await import('$lib/authSession');
const { currentUser } = await import('$lib/presenceIdentity');
const { dmReadableByDefault, setDmReadableByDefault } = await import('./dmSendPreferences');
function signIn(url: string, account: number, guest = false) {
	server = url;
	setAuthToken(`x.${btoa(JSON.stringify({ sub: String(account), is_guest: guest }))}.x`);
	currentUser.set({ dbUserId: account } as never);
}

test('a new chat starts server-readable only where this account chose it', () => {
	const seen: boolean[] = [];
	const stop = dmReadableByDefault.subscribe((value) => seen.push(value));
	signIn('https://a.test', 7);
	expect(get(dmReadableByDefault)).toBe(false); // what was kept without a server counts nowhere
	expect(localStorage.getItem('wabi.dm.readableByDefault')).toBeNull();
	setDmReadableByDefault(true);
	expect(get(dmReadableByDefault)).toBe(true);
	signIn('https://b.test', 7);
	expect(get(dmReadableByDefault)).toBe(false);
	signIn('https://a.test', 8);
	expect(get(dmReadableByDefault)).toBe(false);
	signIn('https://a.test', 7);
	expect(get(dmReadableByDefault)).toBe(true);
	clearAuthSession();
	expect(get(dmReadableByDefault)).toBe(false);
	expect(seen.at(-1)).toBe(false);
	stop();
});

test('another window can take it back, and a guest has no standing choice', () => {
	signIn('https://a.test', 7);
	setDmReadableByDefault(true);
	const key = 'wabi.dm.readableByDefault:https://a.test|7';
	localStorage.setItem(key, '0');
	for (const hear of heard) hear({ key });
	expect(get(dmReadableByDefault)).toBe(false);
	signIn('https://a.test', 7, true);
	setDmReadableByDefault(true);
	expect(get(dmReadableByDefault)).toBe(false);
});
