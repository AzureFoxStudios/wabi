import { expect, mock, test } from 'bun:test';

let server = 'https://a.test';
const kept = new Map<string, string>([['wabi:dock-layout:remote:v1', JSON.stringify({ state: { from: 'before' }, updatedAt: 5 })]]);
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/api', () => ({ getApiBase: () => server }));
let key: string | null = null;
mock.module('$lib/authSession', () => ({ getAuthToken: () => key, getStoredDbUserId: () => null }));
const { loadLayoutState, mergeIntoServerContainer } = await import('./layoutPersistence');

test('each server has its own layout, and the one from before goes to whoever comes first', async () => {
	expect(await loadLayoutState()).toEqual({ from: 'before' } as never);
	server = 'https://b.test';
	expect(await loadLayoutState()).toBeNull();
	server = 'https://a.test';
	expect(await loadLayoutState()).toEqual({ from: 'before' } as never);
});

test('a slow answer does not send the rest to the server somebody went to meanwhile', async () => {
	const asked: string[] = [], real = globalThis.fetch;
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		asked.push(`${init?.method ?? 'GET'} ${url}`);
		server = 'https://b.test';
		return Response.json({ layoutJson: null });
	}) as never;
	server = 'https://a.test';
	try { await Promise.all([mergeIntoServerContainer('key of a', 'railSide', 'left'), mergeIntoServerContainer('key of a', 'railDensity', 'compact')]); }
	finally { globalThis.fetch = real; }
	expect(asked).toEqual(['GET', 'PUT', 'GET', 'PUT'].map((method) => `${method} https://a.test/api/user/layout`));
});
