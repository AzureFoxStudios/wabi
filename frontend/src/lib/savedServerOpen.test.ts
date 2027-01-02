import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
// The real module pulls in the whole add-on registry; only its two metadata reads matter here.
mock.module('./api/config', () => ({ getPublicFrontendAppMetadata: async () => null, getLaunchPageConfigFrom: async () => null }));
let pathname = '/';
const went: string[] = [];
const storage = new Map<string, string>();
const store = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value), removeItem: (key: string) => void storage.delete(key) };
Object.assign(globalThis, {
	localStorage: store,
	sessionStorage: store,
	window: {
		localStorage: store, sessionStorage: store,
		addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
		location: {
			get pathname() { return pathname; }, origin: 'https://here.example', hostname: 'here.example', protocol: 'https:', href: 'https://here.example/', search: '',
			reload: () => void went.push('reload'), assign: (to: string) => void went.push(to)
		}
	}
});
globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
const { openSavedServer } = await import('./savedServerActions');
const { leavingFor } = await import('./serverUrl');
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => { went.length = 0; leavingFor.set(null); });

test('switching from inside the community app reloads it in place', async () => {
	pathname = '/';
	openSavedServer({ url: 'https://other.example', isActive: false });
	await settle();
	expect(went).toEqual(['reload']);
});

test('switching from Host, Join or Personal opens the app instead of reloading that page', async () => {
	for (const page of ['/host', '/join', '/personal']) {
		went.length = 0;
		pathname = page;
		openSavedServer({ url: 'https://other.example', isActive: false });
		await settle();
		expect(went).toEqual(['/']);
	}
});

test('the server you are already in: nothing to do inside the app, a way back from outside it', async () => {
	pathname = '/';
	openSavedServer({ url: 'https://here.example', isActive: true });
	pathname = '/host';
	openSavedServer({ url: 'https://here.example', isActive: true });
	await settle();
	expect(went).toEqual(['/']);
});

test('on the way to another server, a click on the one you are on brings you back', async () => {
	pathname = '/';
	openSavedServer({ url: 'https://other.example', isActive: false });
	openSavedServer({ url: 'https://here.example', isActive: true });
	await settle();
	expect(went).toEqual(['reload', 'reload']);
	expect(get(leavingFor)).toBe('https://here.example');
	openSavedServer({ url: 'https://here.example', isActive: true });
	await settle();
	expect(went).toHaveLength(2);
});

test('whoever is invisible stays invisible at the other address of the same community, and is signed in only where they were', async () => {
	pathname = '/';
	const { getStoredPresence, storePresence } = await import('./presenceChoice');
	const { getAuthToken, setAuthToken } = await import('./authSession');
	const [here, tunnel] = ['https://here.example', 'http://127.0.0.1:41001'];
	storage.set('wabi.tailcat.proxyUrl', tunnel);
	storage.set('wabi.tailcat.prevServerUrl', here);
	setAuthToken('of-here', here);
	storePresence('invisible', here);
	openSavedServer({ url: 'https://other.example', isActive: false });
	await settle();
	expect(getStoredPresence('https://other.example')).toBe('active');
	openSavedServer({ url: tunnel, isActive: false });
	await settle();
	expect([getStoredPresence(tunnel), getAuthToken(tunnel)]).toEqual(['invisible', null]);
	storage.clear();
});

test('a server without an icon of its own is not given the black Wabi drawing as one', async () => {
	const { deriveServerView } = await import('./savedServerUtils');
	const icon = (logoUrl: string) => deriveServerView({ url: 'https://other.example', frontendMetadata: null, launchPageBranding: { brandName: 'Other', logoUrl } } as never, null).effectiveIconUrl;
	for (const stock of ['/wabi-logo-small.webp', '/wabi-logo.png', '/icon.png']) expect(icon(stock)).toBeNull();
	expect(icon('/uploads/ours.png')).toBe('https://other.example/uploads/ours.png');
});
