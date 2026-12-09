import { describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The wired default instance imports the app shell; the tests drive the factory directly.
mock.module('$lib/socket', () => ({ currentUser: writable(null), socket: writable(null) }));
mock.module('$lib/serverUrl', () => ({ activeServerUrl: writable('') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => null }));
mock.module('$lib/api/admin', () => ({ getAdminPolicy: async () => ({ config: {} }) }));
const { createStaffPeerActionsStore, peerAdminsAllowed } = await import('./staffPeerActions');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('peerAdminsAllowed is the switch between two admins only', () => {
	test('admin on admin follows the switch', () => {
		expect(peerAdminsAllowed('admin', 'admin', true)).toBe(true);
		expect(peerAdminsAllowed('Admin', 'ADMIN', true)).toBe(true);
		expect(peerAdminsAllowed('admin', 'admin', false)).toBe(false);
	});

	test('no other pair of ranks is a peer case', () => {
		expect(peerAdminsAllowed('admin', 'owner', true)).toBe(false);
		// The owner acting on an admin is the strict rule, not the switch.
		expect(peerAdminsAllowed('owner', 'admin', true)).toBe(false);
		expect(peerAdminsAllowed('mod', 'mod', true)).toBe(false);
		expect(peerAdminsAllowed('admin', 'mod', true)).toBe(false);
		expect(peerAdminsAllowed('admin', undefined, true)).toBe(false);
		expect(peerAdminsAllowed(null, 'admin', true)).toBe(false);
	});
});

describe('the switch store reads as off unless the server says true', () => {
	const setup = (load: (server: string, token: string) => Promise<any>, role = 'admin') => {
		const scope = writable({ server: 'https://one.example', accountId: 2 as number | null, role: role as string | null });
		const calls: string[] = [];
		const store = createStaffPeerActionsStore({
			scope,
			token: (server) => `token-${server}`,
			load: (server, token) => { calls.push(`${server}|${token}`); return load(server, token); }
		});
		const unsubscribe = store.subscribe(() => {});
		return { scope, store, calls, unsubscribe };
	};

	test('a true value from the server reads as on, with who changed it and when', async () => {
		const { store, unsubscribe } = setup(async () => ({ config: { adminsOnAdmins: true, changedBy: 1, changedAt: '2026-12-09T12:00:00Z' } }));
		await tick();
		expect(get(store)).toEqual({ adminsOnAdmins: true, changedBy: 1, changedAt: '2026-12-09T12:00:00Z', state: 'ready' });
		unsubscribe();
	});

	test('a failed or forbidden read is off', async () => {
		const failed = setup(async () => { throw new Error('Failed to load policy: staff_peer_actions'); });
		await tick();
		expect(get(failed.store).adminsOnAdmins).toBe(false);
		expect(get(failed.store).state).toBe('error');
		failed.unsubscribe();

		const forbidden = setup(async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); });
		await tick();
		expect(get(forbidden.store).adminsOnAdmins).toBe(false);
		forbidden.unsubscribe();
	});

	test('a non-boolean value is off', async () => {
		for (const value of ['true', 1, null, {}, undefined]) {
			const { store, unsubscribe } = setup(async () => ({ config: { adminsOnAdmins: value } }));
			await tick();
			expect(get(store).adminsOnAdmins).toBe(false);
			unsubscribe();
		}
	});

	test('a member, moderator or signed-out account never asks and reads off', async () => {
		for (const role of ['mod', 'member', 'guest']) {
			const { store, calls, unsubscribe } = setup(async () => ({ config: { adminsOnAdmins: true } }), role);
			await tick();
			expect(calls).toEqual([]);
			expect(get(store).adminsOnAdmins).toBe(false);
			unsubscribe();
		}
	});

	test('a server or account switch resets to off before the new answer', async () => {
		let answer = true;
		let release!: () => void;
		let loads = 0;
		const { scope, store, calls, unsubscribe } = setup(async () => {
			loads += 1;
			if (loads > 1) await new Promise<void>((resolve) => { release = resolve; });
			return { config: { adminsOnAdmins: answer } };
		});
		await tick();
		expect(get(store).adminsOnAdmins).toBe(true);

		answer = false;
		scope.set({ server: 'https://two.example', accountId: 2, role: 'admin' });
		expect(get(store).adminsOnAdmins).toBe(false);
		expect(get(store).state).toBe('loading');
		release();
		await tick();
		expect(get(store).adminsOnAdmins).toBe(false);
		expect(calls[1]).toBe('https://two.example|token-https://two.example');
		unsubscribe();
	});

	test('a late answer for the previous server is dropped', async () => {
		let release!: () => void;
		let loads = 0;
		const { scope, store, unsubscribe } = setup(async () => {
			loads += 1;
			const first = loads === 1;
			if (first) await new Promise<void>((resolve) => { release = resolve; });
			return { config: { adminsOnAdmins: first } };
		});
		scope.set({ server: 'https://two.example', accountId: 2, role: 'admin' });
		await tick();
		release();
		await tick();
		expect(get(store).adminsOnAdmins).toBe(false);
		unsubscribe();
	});

	test('refresh reads the switch again', async () => {
		let answer = false;
		const { store, unsubscribe } = setup(async () => ({ config: { adminsOnAdmins: answer } }));
		await tick();
		expect(get(store).adminsOnAdmins).toBe(false);
		answer = true;
		await store.refresh();
		expect(get(store).adminsOnAdmins).toBe(true);
		unsubscribe();
	});
});

describe('the switch is wired where the plan puts it', () => {
	const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

	test('the row saves staff_peer_actions behind a password step-up and is mounted under the staff ranks', () => {
		const row = read('components/admin/StaffPeerActionsRow.svelte');
		expect(row).toContain("'staff_peer_actions'");
		expect(row).toContain('requestStepupToken');
		expect(row).toContain('autocomplete="current-password"');
		const panel = read('components/admin/CommunityRolesPanel.svelte');
		expect(panel).toContain("import StaffPeerActionsRow from './StaffPeerActionsRow.svelte'");
		expect(panel).toMatch(/\{#each staffRanks as rank \(rank\)\}[\s\S]*?\{\/each\}\s*<StaffPeerActionsRow \/>/);
	});

	test('the admin roster lets a peer role change through, and only that', () => {
		const workspace = read('components/AdminWorkspace.svelte');
		const guard = workspace.match(/async function setUserRoleLevel[\s\S]*?const currentRole/)?.[0] ?? '';
		expect(guard).toContain('if (!canChangeTargetRole(user) || !user.dbUserId');
		expect(guard).toContain("nextRole === 'admin'");
		// Badges stay strict: the mutation queue still asks canManageTargetUser.
		expect(workspace).toContain('return Boolean(user && canManageTargetUser(user));');
	});

	test('every locale has every rnp.peer_* key', () => {
		const locales = ['en', 'es', 'th'].map((name) => JSON.parse(read(`i18n/locales/${name}.json`)) as { rnp: Record<string, unknown> });
		const keys = Object.keys(locales[0].rnp).filter((key) => key.startsWith('peer_'));
		expect(keys).toEqual(expect.arrayContaining(['peer_label', 'peer_hint', 'peer_warning', 'peer_owner_only', 'peer_changed', 'peer_password', 'peer_confirm', 'peer_error', 'peer_retry']));
		for (const locale of locales) {
			for (const key of keys) expect(typeof locale.rnp[key]).toBe('string');
		}
		const row = read('components/admin/StaffPeerActionsRow.svelte');
		for (const used of row.matchAll(/'rnp\.(peer_[a-z_]+)'/g)) expect(keys).toContain(used[1]);
	});

	test('the warning does not promise that encrypted messages stay away from an admin who signs in as them', () => {
		// A sign-in as the demoted admin enrolls a new device, and other people's apps add it to
		// the conversation key without asking (docs/ENCRYPTION_STATUS.md, known gaps).
		const en = JSON.parse(read('i18n/locales/en.json')) as { rnp: Record<string, string> };
		const text = en.rnp.peer_warning;
		expect(text).not.toContain('(experimental encrypted messages stay on their devices)');
		expect(text).toContain('server-readable private messages');
		expect(text).toContain('without asking');
		expect(text).toMatch(/encrypted messages sent to them after that/);
		expect(text).toContain('also removes what others, you included, added to it');
	});

	test('non-English locales translate the switch hint, warning and error', () => {
		const load = (name: string) => JSON.parse(read(`i18n/locales/${name}.json`)) as { rnp: Record<string, string> };
		const en = load('en');
		for (const name of ['es', 'th']) {
			const locale = load(name);
			for (const key of ['peer_label', 'peer_hint', 'peer_warning', 'peer_error', 'peer_owner_only']) {
				expect(locale.rnp[key].length).toBeGreaterThan(0);
				expect(locale.rnp[key], `${name}.rnp.${key} is an untranslated English copy`).not.toBe(en.rnp[key]);
			}
			// The old encryption overclaim must not survive in a translation either.
			expect(locale.rnp.peer_warning).not.toContain('stay on their devices');
		}
	});
});

describe('other admins learn about a change without a reload', () => {
	test('a staff-peer-actions-updated signal re-reads the switch', async () => {
		const scope = writable({ server: 'https://one.example', accountId: 2 as number | null, role: 'admin' as string | null });
		let value = false;
		let fire: () => void = () => {};
		let listening = false;
		const store = createStaffPeerActionsStore({
			scope,
			token: (server) => `token-${server}`,
			load: async () => ({ config: { adminsOnAdmins: value } }),
			changes: (onChange) => {
				fire = onChange;
				listening = true;
				return () => {
					fire = () => {};
					listening = false;
				};
			}
		});
		const unsubscribe = store.subscribe(() => {});
		await tick();
		expect(listening).toBe(true);
		expect(get(store).adminsOnAdmins).toBe(false);
		value = true; // the owner turned it on elsewhere
		fire();
		await tick();
		expect(get(store).adminsOnAdmins).toBe(true);
		value = false; // and off again
		fire();
		await tick();
		expect(get(store).adminsOnAdmins).toBe(false);
		unsubscribe();
		expect(listening).toBe(false);
	});

	test('the server emits the signal after saving the switch, and the app listens for it', () => {
		const src = readFileSync(join(import.meta.dir, '../../../core/crates/wabi-server/src/api/admin.rs'), 'utf8');
		expect(src).toContain('"staff-peer-actions-updated"');
		const client = readFileSync(join(import.meta.dir, 'staffPeerActions.ts'), 'utf8');
		expect(client).toContain("'staff-peer-actions-updated'");
	});
});
