import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get, writable } from 'svelte/store';

// The wired default instance imports the app shell; the tests drive the factory directly.
mock.module('$lib/socket', () => ({ currentUser: writable(null), socket: writable(null) }));
mock.module('$lib/serverUrl', () => ({ activeServerUrl: writable('') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => null }));
mock.module('$lib/api/admin', () => ({ getAdminPolicy: async () => ({ config: {} }) }));
const { createSafetyRulesForAdminsStore, readSafetyRulesForAdmins } = await import('./safetyRulesForAdmins');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

test('a stored value reads as on the server', () => {
	expect(readSafetyRulesForAdmins(undefined)).toBe('skip');
	expect(readSafetyRulesForAdmins(null)).toBe('skip');
	for (const bad of [{}, { mode: 'lenient' }, { mode: true }, 'full', 1]) expect(readSafetyRulesForAdmins(bad)).toBe('block');
	for (const mode of ['skip', 'block', 'full'] as const) expect(readSafetyRulesForAdmins({ mode })).toBe(mode);
});

describe('the store', () => {
	const setup = (load: (server: string) => Promise<{ config?: unknown }>, role = 'admin') => {
		const scope = writable({ server: 'https://one.example', accountId: 2 as number | null, role: role as string | null });
		const asked: string[] = [];
		let changed = () => {};
		const store = createSafetyRulesForAdminsStore({
			scope,
			token: () => 'token',
			load: (server) => { asked.push(server); return load(server); },
			changes: (onChange) => { changed = onChange; return () => {}; }
		});
		const stop = store.subscribe(() => {});
		return { scope, store, asked, changed: () => changed(), stop };
	};

	test('a failed or refused read is an error, never a guess', async () => {
		const s = setup(async () => { throw Object.assign(new Error('no'), { status: 403 }); });
		await tick();
		expect(get(s.store).state).toBe('error');
		s.stop();
	});

	test('a moderator never asks', async () => {
		const s = setup(async () => ({ config: { mode: 'skip' } }), 'mod');
		await tick();
		expect(s.asked).toEqual([]);
		s.stop();
	});

	test('another server resets it, and a late answer for the first one is dropped', async () => {
		const release: Record<string, () => void> = {};
		const s = setup((server) => new Promise((resolve) => { release[server] = () => resolve({ config: { mode: server.includes('one') ? 'full' : 'skip' } }); }));
		s.scope.set({ server: 'https://two.example', accountId: 2, role: 'admin' });
		expect(get(s.store).state).toBe('loading');
		release['https://two.example']();
		await tick();
		release['https://one.example']();
		await tick();
		expect(get(s.store)).toEqual({ mode: 'skip', state: 'ready' });
		s.stop();
	});

	test('it is read again when the server says it changed', async () => {
		let mode = 'skip';
		const s = setup(async () => ({ config: { mode } }));
		await tick();
		mode = 'full';
		s.changed();
		await tick();
		expect(get(s.store)).toEqual({ mode: 'full', state: 'ready' });
		s.stop();
	});
});

test('the panel shows the choice, asks for no password and says what the full rule does', () => {
	expect(read('components/admin/SafetyRulesPanel.svelte')).toContain('<SafetyAdminsModeRow />');
	const row = read('components/admin/SafetyAdminsModeRow.svelte');
	expect(row).toContain("saveAdminPolicy(bearer, 'safety_rules_for_admins', { mode })");
	expect(row.toLowerCase()).not.toContain('stepup');
	const [en, es, th] = ['en', 'es', 'th'].map((name) => JSON.parse(read(`i18n/locales/${name}.json`)).safety as Record<string, string>);
	const keys = Object.keys(en).filter((key) => key.startsWith('admins_mode_'));
	expect(keys.length).toBe(13);
	for (const key of keys) for (const other of [es, th]) {
		expect(other[key].length).toBeGreaterThan(0);
		expect(other[key], key).not.toBe(en[key]);
	}
	expect(en.admins_mode_full_desc).toContain('other admins');
	expect(en.admins_mode_full_desc).toContain('only the server owner can lift');
	expect(en.admins_mode_hint).toContain('encrypted messages are not checked');
});
