import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { handOverStaffReset, listStaffPasswordResets, staffPasswordResetAt, takeStaffReset } from './staffPasswordReset';

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });

test('a sign-in answer says when staff reset the password, or nothing', () => {
	expect(staffPasswordResetAt({ staffPasswordReset: { at: 1_766_000_000_000 } })).toBe(1_766_000_000_000);
	for (const answer of [{ staffPasswordReset: null }, {}, null, { staffPasswordReset: {} }, { staffPasswordReset: { at: '5' } }, { staffPasswordReset: { at: NaN } }, { staffPasswordReset: { at: 0 } }]) {
		expect(staffPasswordResetAt(answer)).toBeUndefined();
	}
});

test('whoever signs in on the page of an invitation is told in the app that opens next, once', () => {
	const kept = new Map<string, string>();
	const had = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
	Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) } });
	try {
		// The app's own page asks for it when it opens with a sign-in that is there already.
		expect(readFileSync(new URL('../routes/(app)/+page.svelte', import.meta.url), 'utf8')).toContain('staffResetAt = takeStaffReset(getConfiguredServerUrl(), getStoredDbUserId());');
		const answer = { accessToken: 'a', user: { id: 74 }, staffPasswordReset: { at: 1_766_000_000_000 } };
		handOverStaffReset('http://127.0.0.1:20222/', answer);
		expect(takeStaffReset('http://127.0.0.1:20222', 74)).toBe(1_766_000_000_000);
		expect(takeStaffReset('http://127.0.0.1:20222', 74)).toBeNull();
		// Nobody is told about an account somewhere else, or by a sign-in from before.
		handOverStaffReset('http://127.0.0.1:20222', answer);
		expect(takeStaffReset('https://wabi.example', 74)).toBeNull();
		for (const other of [75, null]) {
			handOverStaffReset('http://127.0.0.1:20222', answer);
			expect(takeStaffReset('http://127.0.0.1:20222', other)).toBeNull();
		}
		handOverStaffReset('http://127.0.0.1:20222', answer);
		handOverStaffReset('http://127.0.0.1:20222', { accessToken: 'b', staffPasswordReset: null });
		expect(takeStaffReset('http://127.0.0.1:20222', 74)).toBeNull();
	} finally {
		if (had) Object.defineProperty(globalThis, 'sessionStorage', had); else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
	}
});

test('the owner reads the record with the token, and a refusal is an error, never an empty list', async () => {
	const seen: [string, RequestInit][] = [];
	const answer = (status: number, body: unknown) => {
		globalThis.fetch = (async (url: unknown, init: RequestInit) => { seen.push([String(url), init]); return new Response(JSON.stringify(body), { status }); }) as typeof fetch;
	};
	const resets = [{ id: 'x', targetUserId: 2, targetUsername: 'member', actorUserId: 1, actorUsername: null, atMs: 5, noticeOpen: true }];
	answer(200, { resets });
	expect(await listStaffPasswordResets('token')).toEqual(resets);
	expect(seen[0][0]).toEndWith('/api/admin/users/password-resets');
	expect(seen[0][1].method).toBe('GET');
	expect(new Headers(seen[0][1].headers).get('authorization')).toBe('Bearer token');
	answer(403, { error: 'Only the server owner can see password resets by staff' });
	await expect(listStaffPasswordResets('token')).rejects.toThrow('Only the server owner');
	answer(200, {});
	await expect(listStaffPasswordResets('token')).rejects.toThrow();
});
