import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let token: string | null = null;
let stored: number | null = null;
mock.module('./authSession', () => ({ getAuthToken: () => token, getStoredDbUserId: () => stored }));
const { callAccountId } = await import('./callIdentity');
const signedIn = (sub: string, guest: boolean) => `h.${btoa(JSON.stringify({ sub, is_guest: guest }))}.s`;

describe('who joins a call', () => {
	beforeEach(() => { token = null; stored = null; });

	test('a guest, who has no stored number, joins as the account it signed in with', () => {
		token = signedIn('41', true);
		expect(callAccountId()).toBe(41);
	});
	test('a member joins as their own account', () => {
		token = signedIn('7', false);
		stored = 7;
		expect(callAccountId()).toBe(7);
	});
	test('nobody signed in is nobody, never account 0', () => {
		expect(callAccountId()).toBeNull();
		token = 'not-a-token';
		expect(callAccountId()).toBeNull();
	});
	test('the calling code asks here and never falls back to account 0', () => {
		const source = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8');
		for (const name of ['callingWabidb.ts', 'calling_impl_core.ts']) {
			expect([name, source(name).includes('callAccountId()'), source(name).includes('getStoredDbUserId(')]).toEqual([name, true, false]);
		}
		expect(/dbUserId \?\? 0/.test(source('callingWabidb.ts'))).toBe(false);
	});
	test('guest sign-in still stores no account number', () => {
		const login = readFileSync(join(import.meta.dir, 'components', 'Login.svelte'), 'utf8');
		const guest = login.slice(login.indexOf('async function handleGuestLogin'), login.indexOf('async function handleRegister'));
		expect(guest).toContain('setStoredDbUserId(null)');
		expect(guest).not.toContain('setStoredDbUserId(result');
	});
});
