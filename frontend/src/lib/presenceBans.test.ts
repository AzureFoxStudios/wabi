import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const items = new Map<string, string>();
const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, removeItem: (key: string) => { items.delete(key); } };
Object.assign(globalThis, { sessionStorage: storage, localStorage: storage, document: { documentElement: { dataset: {} } }, window: { location: new URL('http://127.0.0.1/'), sessionStorage: storage, localStorage: storage, addEventListener() {}, dispatchEvent: () => true } });
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('./socketConnection', () => ({ getSocket: () => null }));
const { attachUserBanListeners, bannedUserIds, currentUser } = await import('./presenceStore');
const { setAuthToken } = await import('./authSession');
const { activeServerUrl } = await import('./serverUrl');

const settle = () => new Promise((done) => setTimeout(done, 5));
function connection() {
	const heard = new Map<string, (payload: unknown) => void>();
	return { heard, socket: { connected: true, on: (name: string, handler: (payload: unknown) => void) => { heard.set(name, handler); }, off() {}, emit() {} } };
}

test('only staff ask for the list of bans, also when the role comes later, and once', async () => {
	const before = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (url: string) => { asked.push(String(url)); return Response.json({ userIds: [7, 8] }); }) as unknown as typeof fetch;
	try {
		const { heard, socket } = connection();
		setAuthToken('token', get(activeServerUrl));
		currentUser.set(null as any);
		const detach = attachUserBanListeners(socket as any);
		for (const highestRole of [undefined, 'member', 'artist', 'guest']) currentUser.set({ id: 'user-1', dbUserId: 1, highestRole } as any);
		await settle();
		expect(asked).toEqual([]);
		// What happened meanwhile is not undone by the list.
		heard.get('user-unbanned')!({ targetUserId: 8 });
		currentUser.set({ id: 'user-1', dbUserId: 1, highestRole: 'mod' } as any);
		currentUser.set({ id: 'user-1', dbUserId: 1, highestRole: 'admin' } as any);
		await settle();
		expect(asked).toHaveLength(1);
		expect([...get(bannedUserIds)]).toEqual([7]);
		detach();
		currentUser.set({ id: 'user-1', dbUserId: 1, highestRole: 'owner' } as any);
		await settle();
		expect(asked).toHaveLength(1);
	} finally { globalThis.fetch = before; }
});
