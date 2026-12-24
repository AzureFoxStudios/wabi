import { describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The wired default instance imports the app shell; the tests drive the factory directly.
mock.module('$lib/socket', () => ({ currentUser: writable(null), socket: writable(null) }));
mock.module('$lib/serverUrl', () => ({ activeServerUrl: writable('') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => null }));
mock.module('$lib/api/admin', () => ({ getAdminPolicy: async () => ({ config: {} }) }));
const { callHelperRowView, createCallHelperPolicyStore, helperAddedByView, readCallHelperPolicy } = await import('./callHelperPolicy');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

const setup = (load: (server: string) => Promise<any>, role = 'admin') => {
	const scope = writable({ server: 'https://one.example', accountId: 2 as number | null, role: role as string | null });
	let fire: (() => void) | null = null;
	let loads = 0;
	const store = createCallHelperPolicyStore({
		scope,
		token: () => 'token',
		load: (server) => { loads++; return load(server); },
		changes: (onChange) => { fire = onChange; return () => { fire = null; }; }
	});
	const stop = store.subscribe(() => {});
	return { scope, store, stop, loads: () => loads, fire: () => fire?.(), listening: () => fire !== null };
};

describe('reading the setting', () => {
	test('only the boolean true lets admins add a machine', () => {
		expect(readCallHelperPolicy({ adminsMayAdd: true, changedBy: 1, changedAt: 'x' })).toEqual({ adminsMayAdd: true, changedBy: 1, changedAt: 'x' });
		for (const value of [false, 'true', 1, null, undefined]) expect(readCallHelperPolicy({ adminsMayAdd: value }).adminsMayAdd).toBe(false);
		for (const config of [null, 'text', undefined]) expect(readCallHelperPolicy(config).adminsMayAdd).toBe(false);
	});
	test('a load gives the value; a failed or refused one is an error with the value off', async () => {
		const ok = setup(async () => ({ config: { adminsMayAdd: true } }));
		await tick();
		expect(get(ok.store)).toMatchObject({ adminsMayAdd: true, state: 'ready' });
		ok.stop();
		const failed = setup(async () => { throw Object.assign(new Error('no'), { status: 403 }); });
		await tick();
		expect(get(failed.store)).toMatchObject({ adminsMayAdd: false, state: 'error' });
		failed.stop();
	});
	test('a member never asks', async () => {
		const member = setup(async () => ({ config: { adminsMayAdd: true } }), 'member');
		await tick();
		expect(member.loads()).toBe(0);
		member.stop();
	});
	test('another server or account drops the old answer, also a late one', async () => {
		const waiting: ((value: any) => void)[] = [];
		const s = setup(() => new Promise((resolve) => waiting.push(resolve)));
		await tick();
		s.scope.set({ server: 'https://two.example', accountId: 3, role: 'admin' });
		await tick();
		waiting[0]({ config: { adminsMayAdd: true } });
		await tick();
		expect(get(s.store)).toMatchObject({ adminsMayAdd: false, state: 'loading' });
		waiting[1]({ config: { adminsMayAdd: false, changedBy: 9 } });
		await tick();
		expect(get(s.store)).toMatchObject({ adminsMayAdd: false, changedBy: 9, state: 'ready' });
		s.stop();
	});
	test('the server signal makes it read again, until nobody looks', async () => {
		let value = true;
		const s = setup(async () => ({ config: { adminsMayAdd: value } }));
		await tick();
		value = false;
		s.fire();
		await tick();
		expect(get(s.store).adminsMayAdd).toBe(false);
		s.stop();
		expect(s.listening()).toBe(false);
	});
});

describe('the row', () => {
	test('only the owner can use the switch, once the value is known', () => {
		expect(callHelperRowView({ owner: true, state: 'ready', adminsMayAdd: true, saving: false }))
			.toEqual({ checked: true, disabled: false, hintKey: 'infra.call_helper_hint', showOwnerOnlyNote: false, showLoadError: false });
		for (const [state, saving] of [['ready', true], ['loading', false], ['error', false]] as const) {
			expect(callHelperRowView({ owner: true, state, adminsMayAdd: true, saving }).disabled).toBe(true);
		}
		expect(callHelperRowView({ owner: true, state: 'error', adminsMayAdd: false, saving: false })).toMatchObject({ checked: false, showLoadError: true });
		expect(callHelperRowView({ owner: false, state: 'ready', adminsMayAdd: true, saving: false }))
			.toEqual({ checked: true, disabled: true, hintKey: 'infra.call_helper_hint_admin', showOwnerOnlyNote: true, showLoadError: false });
	});
	test('a machine says who made its code, or that it was not recorded', () => {
		expect(helperAddedByView({ pairedBy: 7 }, () => 'Sample')).toEqual({ key: 'infra.helper_added_by', values: { name: 'Sample' } });
		expect(helperAddedByView({ pairedBy: 7 })).toEqual({ key: 'infra.helper_added_by', values: { name: '#7' } });
		for (const node of [{}, { pairedBy: null }]) expect(helperAddedByView(node).key).toBe('infra.helper_added_by_unknown');
	});
});

describe('the pieces fit together', () => {
	test('names and places', () => {
		for (const file of ['api/admin.ts', 'api/types.ts']) expect(read(file)).toContain("'call_helper_machines'");
		expect(read('../../../core/crates/wabi-server/src/api/admin.rs')).toContain('"call-helper-machines-updated"');
		expect(read('callHelperPolicy.ts')).toContain("'call-helper-machines-updated'");
		const row = read('components/admin/CallHelperPolicyRow.svelte');
		expect(row).toContain("saveAdminPolicy(bearer, 'call_helper_machines'");
		expect(row).toContain('infra.call_helper_warning');
		expect(row).not.toContain('requestStepupToken');
		const page = read('components/admin/InfrastructureCenter.svelte');
		const at = (text: string) => page.indexOf(text);
		expect(at('class="helper-panel"')).toBeLessThan(at('<CallHelperPolicyRow {owner} />'));
		expect(at('<CallHelperPolicyRow {owner} />')).toBeLessThan(at('{#each nodes as node'));
	});
	test('the words exist in every language', () => {
		const infra = (code: string) => JSON.parse(read(`i18n/locales/${code}.json`)).infra as Record<string, string>;
		const en = infra('en');
		const keys = Object.keys(en).filter((key) => /^(call_helper_|helper_added_by)/.test(key));
		expect(keys.length).toBeGreaterThan(12);
		for (const code of ['es', 'th']) {
			const other = infra(code);
			for (const key of keys) {
				expect(other[key]).toBeTruthy();
				expect(other[key]).not.toBe(en[key]);
			}
		}
		expect(en.call_helper_warning).toContain('account numbers');
		expect(en.call_helper_warning).toContain('whoever runs this server');
		expect(en.call_helper_hint).toContain('cancelled');
		expect(en.call_helper_hint).toContain('always asks for the call power');
		expect(en.call_helper_how).not.toContain('yet');
	});
});
