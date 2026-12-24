import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from 'svelte/store';

let server = 'https://one.test';
const cleared: Array<(server: string) => void> = [];
mock.module('./authSession', () => ({ getAuthToken: () => 'token', onAuthSessionCleared: (listener: (server: string) => void) => { cleared.push(listener); return () => {}; } }));
mock.module('./serverUrl', () => ({ getServerUrl: () => server, normalizeServerUrl: (url: string) => url }));
const { handleLabel, loadHandle, userHandles } = await import('./userHandles');
const mia = { dbUserId: 7, handle: null, username: 'Mia Member', highestRole: 'member', isRegistered: true };
let calls: string[] = [];
const answer = (body: unknown, status = 200) => (async (url: string) => { calls.push(url); return Response.json(body, { status }); }) as unknown as typeof fetch;

describe('the handle on a profile', () => {
	beforeEach(() => { server = 'https://one.test'; calls = []; for (const clear of cleared) { clear('https://one.test'); clear('https://two.test'); } });

	test('a display name is never dressed up as a handle', () => {
		expect(handleLabel(mia, {})).toBe('Mia Member');
		expect(handleLabel({ ...mia, handle: 'mia_m' }, {})).toBe('@mia_m');
	});
	test('the handle is asked for once and then shown', async () => {
		await loadHandle(mia, answer({ handle: 'mia_m' }));
		await loadHandle(mia, answer({ handle: 'mia_m' }));
		expect(calls).toEqual(['https://one.test/api/user/profile/7']);
		expect(handleLabel(mia, get(userHandles))).toBe('@mia_m');
	});
	test('it belongs to its server, and sign-out forgets it', async () => {
		await loadHandle(mia, answer({ handle: 'mia_m' }));
		server = 'https://two.test';
		expect(handleLabel(mia, get(userHandles))).toBe('Mia Member');
		server = 'https://one.test';
		for (const clear of cleared) clear('https://two.test');
		expect(handleLabel(mia, get(userHandles))).toBe('@mia_m');
		for (const clear of cleared) clear('https://one.test');
		expect(handleLabel(mia, get(userHandles))).toBe('Mia Member');
	});
	test('a failure leaves the plain name and is not asked again at once', async () => {
		await loadHandle(mia, answer({}, 500));
		await loadHandle(mia, answer({ handle: 'mia_m' }));
		expect(calls).toHaveLength(1);
		expect(handleLabel(mia, get(userHandles))).toBe('Mia Member');
	});
	test('a guest is shown by name and not asked about', async () => {
		const guest = { ...mia, username: 'Visitor', highestRole: 'guest', isRegistered: false };
		await loadHandle(guest, answer({ handle: 'visitor' }));
		expect(calls).toEqual([]);
		expect(handleLabel(guest, get(userHandles))).toBe('Visitor');
	});
	test('the profile card, the sidebar foot and profile settings use it', () => {
		const read = (path: string) => readFileSync(join(import.meta.dir, 'components', path), 'utf8');
		for (const path of ['UserPopoutImpl.svelte', 'sidebar/ProfileCard.svelte', 'settings/ProfileSettingsTab.svelte']) expect([path, read(path).includes('$userHandles')]).toEqual([path, true]);
		expect(read('UserPopoutImpl.svelte')).not.toContain('liveUser?.handle || liveUser?.username');
		expect(read('sidebar/ProfileCard.svelte')).not.toContain('@{displayHandle}');
	});
});
