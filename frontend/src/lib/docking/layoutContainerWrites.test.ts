import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async () => null }));
mock.module('$lib/api', () => ({ getApiBase: () => 'http://wabi.test' }));
let account = 7;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token', getStoredDbUserId: () => account }));
mock.module('$lib/tauri-platform', () => ({ isTauriRuntime: () => false }));

const { loadLayoutState, mergeIntoServerContainer, queuePersist } = await import('./layoutPersistence');
const { createDefaultLayoutState, getNavTabset } = await import('./layoutSchema');

describe('the shared /api/user/layout container', () => {
	test('overlapping writers run one GET-merge-PUT at a time, so no slot is lost', async () => {
		// A fake server whose GET is slow: without serialising, both writers read {} first and
		// the later PUT drops the earlier slot.
		let stored: Record<string, unknown> = { layout: { v: 1 } };
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (_url: string, init?: RequestInit) => {
			if (init?.method === 'PUT') {
				stored = JSON.parse(JSON.parse(String(init.body)).layoutJson);
				return new Response('{}', { status: 200 });
			}
			const snapshot = JSON.stringify(stored);
			await sleep(20);
			return new Response(JSON.stringify({ layoutJson: snapshot }), { status: 200 });
		}) as typeof fetch;
		try {
			const results = await Promise.all([
				mergeIntoServerContainer('token', 'railDensity', 'compact'),
				mergeIntoServerContainer('token', 'railSide', 'right'),
				mergeIntoServerContainer('token', 'layout', { v: 2 })
			]);
			expect(results).toEqual([true, true, true]);
			expect(stored).toEqual({ layout: { v: 2 }, railDensity: 'compact', railSide: 'right' });
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test('a failed write does not stop the next one', async () => {
		const realFetch = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = (async (_url: string, init?: RequestInit) => {
			calls += 1;
			if (calls === 1) throw new Error('offline');
			if (init?.method === 'PUT') return new Response('{}', { status: 200 });
			return new Response(JSON.stringify({ layoutJson: null }), { status: 200 });
		}) as typeof fetch;
		try {
			const first = mergeIntoServerContainer('token', 'railSide', 'left');
			const second = mergeIntoServerContainer('token', 'railDensity', 'roomy');
			expect(await first).toBe(false); // the GET failed: nothing is written over what it did not see
			expect(await second).toBe(true);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test('what the server keeps is not replaced when it could not be read', async () => {
		const stored = { layout: { v: 1 }, railSide: 'left', theme: { theme_id: 'dusk' } };
		const realFetch = globalThis.fetch;
		for (const failedRead of [
			async () => { throw new Error('offline'); },
			async () => new Response('{"error":"busy"}', { status: 503 }),
			async () => new Response('<html>', { status: 200 })
		]) {
			let after: unknown = stored;
			globalThis.fetch = (async (_url: string, init?: RequestInit) => {
				if (init?.method !== 'PUT') return failedRead();
				after = JSON.parse(JSON.parse(String(init.body)).layoutJson);
				return new Response('{}', { status: 200 });
			}) as typeof fetch;
			try {
				expect(await mergeIntoServerContainer('token', 'railDensity', 'compact')).toBe(false);
				expect(after).toEqual(stored);
			} finally {
				globalThis.fetch = realFetch;
			}
		}
	});
});

describe('the layout after a reload', () => {
	const layout = (width: number) => {
		const state = createDefaultLayoutState();
		getNavTabset(state.workspaces.default).size = width;
		return state;
	};
	const width = async () => getNavTabset((await loadLayoutState())!.workspaces.default).size;
	const moment = (ms = 15) => new Promise((over) => setTimeout(over, ms));
	const { fetch: realFetch, setTimeout: realTimeout, localStorage: realStorage } = globalThis;
	const { warn } = console;
	/** What the account has, and when it got it. The server counts in microseconds. */
	let server = { layoutJson: '', updatedAt: 0 };
	let line = true;
	const has = () => getNavTabset(JSON.parse(server.layoutJson).layout.workspaces.default).size;
	const saveThere = (width: number, minutesAgo: number) => { server = { layoutJson: JSON.stringify({ layout: layout(width) }), updatedAt: (Date.now() - minutesAgo * 60_000) * 1000 }; };

	beforeEach(() => {
		const kept = new Map<string, string>();
		globalThis.localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } } as unknown as Storage;
		// Nobody waits here for the two seconds in which changes are gathered.
		globalThis.setTimeout = ((run: () => void, ms?: number) => realTimeout(run, ms === 2000 ? 0 : ms)) as unknown as typeof setTimeout;
		globalThis.fetch = (async (_url: string, init?: RequestInit) => {
			if (!line) throw new TypeError('Failed to fetch');
			if (init?.method !== 'PUT') return new Response(JSON.stringify(server), { status: 200 });
			server = { layoutJson: JSON.parse(String(init.body)).layoutJson, updatedAt: Date.now() * 1000 };
			return new Response('{"ok":true}', { status: 200 });
		}) as typeof fetch;
		console.warn = () => {};
		account = 7;
		line = true;
	});
	afterEach(() => Object.assign(globalThis, { fetch: realFetch, setTimeout: realTimeout, localStorage: realStorage }) && Object.assign(console, { warn }));

	test('a change made without a line is kept, and the account gets it as soon as it can', async () => {
		saveThere(240, 10);
		line = false;
		queuePersist(layout(310));
		await moment();
		expect(await width()).toBe(310);
		line = true;
		expect(await width()).toBe(310);
		await moment();
		expect(has()).toBe(310);
		// From here on the account's copy counts again.
		saveThere(280, 1);
		expect(await width()).toBe(280);
	});

	test('what another device saved after that comes first', async () => {
		line = false;
		queuePersist(layout(310));
		await moment();
		line = true;
		saveThere(280, -1);
		expect(await width()).toBe(280);
		await moment();
		expect(has()).toBe(280);
	});

	test('it stays with the account it was made for', async () => {
		line = false;
		queuePersist(layout(310));
		await moment();
		line = true;
		saveThere(280, 10);
		account = 8;
		expect(await width()).toBe(280);
		await moment();
		expect(has()).toBe(280);
	});
});
