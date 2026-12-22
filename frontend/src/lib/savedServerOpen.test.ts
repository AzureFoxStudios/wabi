import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
// The real module pulls in the whole add-on registry; only its two metadata reads matter here.
mock.module('./api', () => ({ getPublicFrontendAppMetadata: async () => null, getLaunchPageConfigFrom: async () => null }));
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => { went.length = 0; });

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
