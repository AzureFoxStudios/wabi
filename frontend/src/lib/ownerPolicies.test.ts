import { describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The wired stores import the app shell; the tests drive the factory directly.
mock.module('$lib/socket', () => ({ currentUser: writable(null), socket: writable(null) }));
mock.module('$lib/serverUrl', () => ({ activeServerUrl: writable('') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => null }));
mock.module('$lib/api/admin', () => ({ getAdminPolicy: async () => ({ config: {} }) }));
const { createOwnerPolicyStore } = await import('./ownerPolicyStore');
const { adminsMayDelete, mayDeleteChannels } = await import('./channelDeletionPolicy');
const { onlyExactCopiesRefused } = await import('./accountNamesPolicy');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

function setup(load: () => Promise<any>, relaxed = adminsMayDelete, role = 'admin') {
	const scope = writable({ server: 'https://one.example', accountId: 2 as number | null, role: role as string | null });
	let change = () => {};
	let calls = 0;
	const store = createOwnerPolicyStore({
		scope, relaxed, token: () => 'token',
		load: () => { calls += 1; return load(); },
		changes: (onChange) => { change = onChange; return () => {}; }
	});
	const stop = store.subscribe(() => {});
	return { scope, store, stop, change: () => change(), calls: () => calls };
}

describe('a setting only the owner changes reads as strict unless the server says otherwise', () => {
	test('deleting channels: only a real true lets admins', async () => {
		for (const [config, expected] of [
			[{ adminsMayDelete: true }, true], [{ adminsMayDelete: false }, false], [{ adminsMayDelete: 'true' }, false],
			[{ adminsMayDelete: 1 }, false], [{}, false], [null, false], [undefined, false]
		] as const) {
			const { store, stop } = setup(async () => ({ config }));
			await tick();
			expect(get(store)).toEqual({ relaxed: expected, state: 'ready' });
			stop();
		}
	});

	test('names: only a real false relaxes', async () => {
		for (const [config, expected] of [
			[{ refuseLookAlikes: false }, true], [{ refuseLookAlikes: true }, false], [{ refuseLookAlikes: 'false' }, false],
			[{ refuseLookAlikes: null }, false], [{ refuseLookAlikes: 0 }, false], [{}, false], [null, false]
		] as const) {
			const { store, stop } = setup(async () => ({ config }), onlyExactCopiesRefused);
			await tick();
			expect(get(store).relaxed).toBe(expected);
			stop();
		}
	});

	test('a failed or refused read is strict, and a member never asks', async () => {
		const failed = setup(async () => { throw new Error('Forbidden'); });
		await tick();
		expect(get(failed.store)).toEqual({ relaxed: false, state: 'error' });
		failed.stop();
		const member = setup(async () => ({ config: { adminsMayDelete: true } }), adminsMayDelete, 'member');
		await tick();
		expect(member.calls()).toBe(0);
		expect(get(member.store).relaxed).toBe(false);
		member.stop();
	});

	test('a server switch forgets the old answer, and a late one is dropped', async () => {
		const release: (() => void)[] = [];
		const answers = [true, false];
		const { scope, store, stop } = setup(async () => {
			const answer = answers.shift();
			await new Promise<void>((resolve) => release.push(resolve));
			return { config: { adminsMayDelete: answer } };
		});
		scope.set({ server: 'https://two.example', accountId: 2, role: 'admin' });
		expect(get(store)).toEqual({ relaxed: false, state: 'loading' });
		release[1]();
		await tick();
		release[0]();
		await tick();
		expect(get(store)).toEqual({ relaxed: false, state: 'ready' });
		stop();
	});

	test('the signal from the server reads the setting again', async () => {
		let on = true;
		const { store, stop, change } = setup(async () => ({ config: { adminsMayDelete: on } }));
		await tick();
		expect(get(store).relaxed).toBe(true);
		on = false;
		change();
		await tick();
		expect(get(store).relaxed).toBe(false);
		stop();
	});
});

describe('who sees Delete on a channel', () => {
	test('the owner always, an admin while the switch is on, nobody else', () => {
		expect(mayDeleteChannels('owner', false)).toBe(true);
		expect(mayDeleteChannels('admin', false)).toBe(false);
		expect(mayDeleteChannels('admin', true)).toBe(true);
		for (const role of ['mod', 'member', '', null, undefined]) expect(mayDeleteChannels(role, true)).toBe(false);
	});

	test('both menus use it, and the switch sits in one place', () => {
		expect(read('components/ChannelSidebar.svelte')).toContain("(noun === 'group' ? canCreateChannel : $canDeleteCommunityChannel)");
		expect(read('components/sidebar/ChannelSettingsModal.svelte')).toContain('canDeleteChannel = $canDeleteCommunityChannel');
		const admin = read('components/AdminWorkspace.svelte');
		expect(admin.match(/<ChannelDeletionRow/g)).toHaveLength(1);
		expect(admin).toMatch(/section === 'channels'\}\s*\{#if canManageRoles\}\s*<ChannelDeletionRow \/>/);
		for (const elsewhere of ['components/admin/ChannelAccessPanel.svelte', 'components/AdminCenterStage.svelte']) {
			expect(read(elsewhere)).not.toContain('ChannelDeletionRow');
		}
		expect(read('components/admin/OwnerSwitchRow.svelte')).not.toContain('password"');
	});
});

describe('look-alike names in Admin › People', () => {
	test('the panel is mounted once, and the list is the owner\'s alone', () => {
		const admin = read('components/AdminWorkspace.svelte');
		expect(admin.match(/<AccountNamesPanel/g)).toHaveLength(1);
		expect(admin.indexOf('<AccountNamesPanel')).toBeGreaterThan(admin.indexOf("{:else if section === 'users'}"));
		expect(admin.indexOf('<AccountNamesPanel')).toBeLessThan(admin.indexOf("{:else if section === 'roles'}"));
		const panel = read('components/admin/AccountNamesPanel.svelte');
		expect(panel).toContain('if (server && isOwner) void load(server)');
		expect(panel).toMatch(/\{#if isOwner\}\s*<div class="names__list"/);
	});

	test('every sentence exists in all three languages', () => {
		const locales = ['en', 'es', 'th'].map((name) => JSON.parse(read(`i18n/locales/${name}.json`)));
		for (const [section, keys] of [
			['acn', Object.keys(locales[0].acn)], ['owner_switch', Object.keys(locales[0].owner_switch)],
			['channel_access', ['admins_delete', 'admins_delete_hint']]
		] as const) {
			for (const key of keys) {
				const [en, es, th] = locales.map((locale) => locale[section][key]);
				expect(en && es && th).toBeTruthy();
				expect(es).not.toBe(en);
				expect(th).not.toBe(en);
			}
		}
	});
});
