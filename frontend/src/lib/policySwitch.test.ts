import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get, writable } from 'svelte/store';
import { createPolicySwitch, readPolicySwitch, type PolicySwitchScope } from './policySwitch';
import { caseControlsShown } from './reportHandling';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const one: PolicySwitchScope = { server: 'https://one.example', accountId: 2, role: 'admin' };

test('only a real true reads as on', () => {
	expect(readPolicySwitch({ beforeSignIn: true, changedBy: 3, changedAt: 'x' }, 'beforeSignIn')).toEqual({ on: true, changedBy: 3, changedAt: 'x' });
	for (const config of [undefined, null, {}, 'on', { beforeSignIn: 'true' }, { beforeSignIn: 1 }, { beforeSignIn: null }, { moderatorsHandle: true }]) {
		expect(readPolicySwitch(config, 'beforeSignIn').on).toBe(false);
	}
});

describe('one switch', () => {
	function setup(start: PolicySwitchScope = one) {
		const scope = writable(start);
		const server = { value: true as unknown, fail: null as unknown, saveFails: null as unknown, loads: 0, saved: [] as unknown[] };
		let waiting: Array<() => void> | null = null;
		let changed = () => {};
		const store = createPolicySwitch({
			field: 'moderatorsHandle', scope,
			load: async () => {
				server.loads += 1;
				const value = server.value;
				if (waiting) await new Promise<void>((resolve) => waiting!.push(resolve));
				if (server.fail) throw server.fail;
				return { config: { moderatorsHandle: value } };
			},
			save: async (_scope, body, stillHere) => {
				if (server.saveFails) throw server.saveFails;
				if (!stillHere()) throw new Error('moved');
				server.saved.push(body);
				server.value = body.moderatorsHandle;
			},
			changes: (onChange) => { changed = onChange; return () => {}; }
		});
		const stop = store.subscribe(() => {});
		return { scope, server, store, stop, signal: () => changed(), hold: () => (waiting = []), release: () => { waiting?.forEach((go) => go()); waiting = null; } };
	}

	test('shows what the server says, and asks again when told', async () => {
		const s = setup();
		await tick();
		expect(get(s.store)).toMatchObject({ on: true, state: 'ready' });
		s.server.value = false;
		s.signal();
		await tick();
		expect(get(s.store).on).toBe(false);
		s.stop();
	});

	test('a read that fails is not known, and off', async () => {
		const s = setup();
		await tick();
		s.server.fail = Object.assign(new Error('no'), { status: 503 });
		await s.store.refresh();
		expect(get(s.store)).toMatchObject({ on: false, state: 'error' });
		s.stop();
	});

	test('nobody but the owner and admins asks', async () => {
		for (const role of ['mod', 'member', 'guest', null]) {
			const s = setup({ ...one, role });
			await tick();
			expect([s.server.loads, get(s.store).on]).toEqual([0, false]);
			s.stop();
		}
	});

	test('another server never shows the previous answer, nor a late one', async () => {
		const s = setup();
		await tick();
		s.hold();
		const late = s.store.refresh();
		s.server.value = false;
		s.scope.set({ ...one, server: 'https://two.example' });
		expect(get(s.store)).toMatchObject({ on: false, state: 'loading' });
		s.release();
		await late;
		await tick();
		expect(get(s.store)).toMatchObject({ on: false, state: 'ready' });
		s.stop();
	});

	test('a save shows the server’s value afterwards, also when it failed', async () => {
		const s = setup();
		await tick();
		expect(await s.store.save(false)).toBe('saved');
		expect(s.server.saved).toEqual([{ moderatorsHandle: false }]);
		expect(get(s.store).on).toBe(false);
		for (const [error, outcome] of [[{ status: 403 }, 'refused'], [{ status: 503 }, 'unsure'], [new Error('offline'), 'unsure']] as const) {
			s.server.saveFails = error;
			expect(await s.store.save(true)).toBe(outcome);
			expect(get(s.store)).toMatchObject({ on: false, state: 'ready' });
		}
		s.server.saveFails = null;
		const save = s.store.save(true);
		s.scope.set({ ...one, accountId: 9 });
		expect(await save).toBe('moved');
		s.stop();
	});
});

test('the inbox buttons follow the server’s word about this person', () => {
	expect(caseControlsShown({}, true)).toBe(true);
	expect(caseControlsShown({}, undefined)).toBe(true); // an older server
	expect(caseControlsShown({}, false)).toBe(false);
	expect(caseControlsShown({ aboutYou: true }, true)).toBe(false);
	const inbox = read('components/admin/ModerationCenter.svelte');
	expect(inbox).toContain('youMayHandleReports');
	expect(inbox).toContain("onServerEvent('report-handling-updated'");
});

test('both switches are wired to the names the server knows', () => {
	const wired = read('policySwitches.ts');
	const server = read('../../../core/crates/wabi-server/src/api/admin.rs');
	for (const name of ['report_handling', 'moderatorsHandle', 'reference_desk_visibility', 'beforeSignIn', 'report-handling-updated']) {
		expect(wired).toContain(`'${name}'`);
		expect(server).toContain(`"${name}"`);
	}
	expect(read('components/AdminCenterStage.svelte')).toContain('{#if canManageServer(role)}<ReportHandlingRow />{/if}');
	const branding = read('components/admin/FrontendMetadataPanel.svelte');
	expect(branding.indexOf("<h3>{$_('fmp.desk_title')}</h3>")).toBeLessThan(branding.indexOf('<DeskVisibilityRow />'));
	expect(branding).toContain('<DeskVisibilityRow />');
});

test('the switches have words in every language that promise nothing', () => {
	const keys = [...['label', 'hint', 'on', 'off'].map((name) => ['fmp', `desk_visibility_${name}`]), ['mod', 'handling_label'], ['mod', 'handling_desc'], ['mod', 'admins_handle_note'],
		...['owner_only', 'loading', 'load_failed', 'saving', 'saved', 'refused', 'unsure', 'changed'].map((name) => ['policy_switch', name])];
	const [en, es, th] = ['en', 'es', 'th'].map((code) => JSON.parse(read(`i18n/locales/${code}.json`)));
	for (const [section, name] of keys) {
		const text = en[section][name];
		expect(text, name).toBeTruthy();
		expect(text).not.toMatch(/\b(private|secure|verified)\b/i);
		for (const other of [es, th]) {
			expect(other[section][name], name).toBeTruthy();
			expect(other[section][name]).not.toBe(text);
		}
	}
	expect(en.fmp.desk_visibility_on).toContain('not signed in');
	expect(en.fmp.desk_visibility_off).toContain('link');
});

test('the app says who asks for the Reference Desk', () => {
	const source = read('api/config.ts');
	const body = source.slice(source.indexOf('function getPublicFrontendAppMetadata'), source.indexOf('function getPublicAuthPolicy'));
	expect(body.indexOf('ensureFreshAccessToken(baseUrl)')).toBeGreaterThan(0);
	expect(body.indexOf('ensureFreshAccessToken(baseUrl)')).toBeLessThan(body.indexOf('fetchWithTimeout('));
	expect(body).toMatch(/getAuthToken\(baseUrl\)/);
	expect(body).toContain('Authorization: `Bearer ${token}`');
});
