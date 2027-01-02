/** An account has eight places for device keys. A device that gets one of the last says so, once, and leads to their list. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { addMessages, init } from 'svelte-i18n';
import en from './i18n/locales/en.json';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });

const SERVER = 'https://wabi.test';
const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => { store.set(key, value); },
	removeItem: (key: string) => { store.delete(key); }
} });
let account = 1, dismissed = 0, signedIn = true;
const signedOut = new Set<() => void>();
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({
	keyOfAccount: () => null, onAuthSessionCleared: (then: () => void) => { signedOut.add(then); return () => { signedOut.delete(then); }; },
	getAuthToken: () => signedIn ? `e30.${Buffer.from(JSON.stringify({ sub: account })).toString('base64url')}.sig` : null
}));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => SERVER }));
const said: { message: string; action?: string; onAction?: () => void }[] = [];
mock.module('./toast', () => ({ toast: (message: string, options = {}) => { said.push({ message, ...options }); return { id: said.length, dismiss: () => { dismissed += 1; } }; } }));

/** What the server has: the others, and when this one was seen. */
let others = 0, mine = '', seen = 'now', asked: string[] = [], onPost: (() => void) | null = null, onList: (() => void) | null = null, listFails = false, refuse = false;
globalThis.fetch = (async (url: string, options?: RequestInit) => {
	asked.push(`${options?.method ?? 'GET'} ${new URL(url).pathname}`);
	if (options?.method === 'POST') {
		const { deviceId } = JSON.parse(String(options.body));
		mine = deviceId;
		onPost?.();
		if (refuse) return new Response('{}', { status: 409 });
		return Response.json({ device: { deviceId, createdAt: 'now', lastSeenAt: seen } });
	}
	onList?.();
	if (listFails) return new Response('{}', { status: 500 });
	return Response.json({ devices: Array.from({ length: others + 1 }, (_, n) => ({ deviceId: n ? `d_${n}` : mine, encryptionPublicKey: 'AA==', signingPublicKey: 'AA==', revokedAt: null, lastSeenAt: 'now' })) });
}) as typeof fetch;

const { ensureE2eeDeviceRegistered, renameThisE2eeDevice } = await import('./e2ee');
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
const added = async (beside: number) => { account += 1; others = beside; await ensureE2eeDeviceRegistered(); await settled(); };
beforeEach(() => { said.length = 0; asked = []; seen = 'now'; onPost = onList = null; listFails = refuse = false; signedIn = true; });

test('only the last places are worth a word, and the very last one says so', async () => {
	await added(5);
	expect(said).toEqual([]);
	await added(6);
	await added(7);
	expect(said.map(({ message }) => message)).toEqual([
		expect.stringContaining('7 of 8 places for your device keys are taken'),
		expect.stringContaining('All 8 places for your device keys are taken')
	]);
});

test('it is said once, and an older device neither says it nor asks for the list', async () => {
	await added(7);
	await renameThisE2eeDevice('Laptop');
	await settled();
	expect(said).toHaveLength(1);
	expect(asked.filter((one) => one.startsWith('GET'))).toHaveLength(1);
	asked = [];
	seen = 'later';
	await added(7);
	expect([said.length, asked]).toEqual([1, ['POST /api/e2ee/devices']]);
});

test('it belongs to the account that got the place: nothing is said or written down for another one', async () => {
	onPost = () => { account += 1; };
	await expect(added(7)).rejects.toThrow('somebody else');
	await settled();
	expect([said, asked.filter((one) => one.startsWith('GET'))]).toEqual([[], []]);
	onPost = null;
	onList = () => { account += 1; };
	await added(7);
	expect(said).toEqual([]);
	expect([...store.keys()].filter((key) => key.startsWith('wabi:e2ee-place-told') && Number(key.split('|')[1]) >= account - 3)).toEqual([]);
});

test('it says nothing where this device is not in the list, and goes when somebody signs out', async () => {
	onList = () => { mine = 'somebody-else'; };
	await added(7);
	expect(said).toEqual([]);
	onList = null;
	await added(7);
	const before = dismissed;
	for (const then of [...signedOut]) then();
	expect([said.length, dismissed > before]).toEqual([1, true]);
});

test('whoever signs out while the list is on its way hears it at the next start', async () => {
	onList = () => { signedIn = false; };
	await added(7);
	expect([said, store.has(`wabi:e2ee-place-told:v1:${SERVER}|${account}`)]).toEqual([[], false]);
	onList = null;
	signedIn = true;
	await renameThisE2eeDevice('Laptop');
	await settled();
	expect(said).toHaveLength(1);
});

test('a removed device starts over only for the account it belongs to', async () => {
	// The server says 409 to the old identity, and by then somebody else is signed in.
	others = 0;
	account += 1;
	const first = account, kept = () => [...store.entries()].filter(([key]) => key.includes(`|${first + 1}`)).length;
	refuse = true;
	onPost = () => { account = first + 1; };
	await expect(ensureE2eeDeviceRegistered()).rejects.toThrow('somebody else');
	expect([kept(), asked]).toEqual([0, ['POST /api/e2ee/devices']]);
	account = first + 1;
});

test('a second tab stays quiet while the first one asks, and a list that fails is asked for again', async () => {
	let marked = 0;
	onList = () => { marked = [...store.keys()].filter((key) => key === `wabi:e2ee-place-told:v1:${SERVER}|${account}`).length; };
	listFails = true;
	await added(7);
	expect([marked, said.length]).toEqual([1, 0]);
	listFails = false;
	await renameThisE2eeDevice('Laptop');
	await settled();
	expect(said).toHaveLength(1);
});

test('its button opens Settings at the list; a window without Settings says where they are', async () => {
	const page = new EventTarget(), tabs: string[] = [];
	Object.assign(globalThis, { window: page });
	await added(7);
	const open = (event: Event) => { event.preventDefault(); tabs.push((event as CustomEvent).detail.tab); };
	page.addEventListener('wabi:open-settings', open);
	said[0].onAction?.();
	page.removeEventListener('wabi:open-settings', open);
	expect([tabs, said.length]).toEqual([['server'], 1]);
	said[0].onAction?.();
	expect(said[1].message).toContain('main window');
	Reflect.deleteProperty(globalThis, 'window');
});
