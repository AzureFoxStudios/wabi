import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get, writable } from 'svelte/store';
import { loreControls, type MyLoreAccess } from './loreAccess';

// The wired store imports the app shell; the tests drive the factory directly.
mock.module('$lib/socket', () => ({ currentUser: writable(null), socket: writable(null) }));
mock.module('$lib/serverUrl', () => ({ activeServerUrl: writable('') }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => null }));
mock.module('$lib/api/lore', () => ({ fetchMyLoreAccess: async () => [] }));
const { createMyLoreAccess } = await import('./myLoreAccess');

const source = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');
const known = (...rights: string[]): MyLoreAccess => ({ state: 'known', rights });
const member = { highestRole: 'member', isRegistered: true };
/** The names of what is offered. */
const offered = (...args: Parameters<typeof loreControls>) => Object.entries(loreControls(...args)).filter(([, may]) => may).map(([name]) => name).sort();
const EVERYTHING = ['canApprove', 'canBranch', 'canCommit', 'canLock', 'canMakeKey', 'canManage', 'canManageRoles', 'canPromote', 'canStage'];

describe('each Lore button follows the right the server asks for it', () => {
	test('one right, its buttons, and no other', () => {
		expect(offered(known('lore.lock'), member)).toEqual(['canLock']);
		expect(offered(known('lore.stage'), member)).toEqual(['canMakeKey', 'canPromote', 'canStage']);
		expect(offered(known('lore.commit'), member)).toEqual(['canBranch', 'canCommit', 'canPromote']);
		expect(offered(known('lore.manage-binding'), member)).toEqual(['canBranch', 'canCommit']);
		expect(offered(known('lore.approve'), member)).toEqual(['canApprove']);
		expect(offered(known('lore.admin'), member)).toEqual(['canManage']);
		expect(offered(known(), { highestRole: 'developer', isRegistered: true })).toEqual([]);
	});

	test('the Lore roles belong to the owner and admins, whatever a role lists', () => {
		const all = known('lore.stage', 'lore.commit', 'lore.approve', 'lore.lock', 'lore.manage-binding', 'lore.admin');
		expect(offered(all, { highestRole: 'Owner', isRegistered: true })).toEqual(EVERYTHING);
		expect(offered(all, member)).toEqual(EVERYTHING.filter((name) => name !== 'canManageRoles'));
	});

	test('a mirror changes nothing, and a preview offers nothing', () => {
		const developer = known('lore.stage', 'lore.commit', 'lore.approve', 'lore.lock');
		expect(offered(developer, member, { mirror: true })).toEqual(['canCommit', 'canMakeKey', 'canPromote']);
		expect(offered(developer, member, { preview: true })).toEqual([]);
	});

	test('before the answer nothing is offered; without one the unedited roles count, for a guest none', () => {
		for (const role of ['owner', 'developer', 'artist', 'member']) expect(offered({ state: 'loading' }, { highestRole: role, isRegistered: true })).toEqual([]);
		const guess = (highestRole: string, isRegistered = true) => offered({ state: 'unknown' }, { highestRole, isRegistered });
		expect(guess('Admin')).toEqual(EVERYTHING);
		expect(guess('developer')).toEqual(['canApprove', 'canBranch', 'canCommit', 'canLock', 'canMakeKey', 'canPromote', 'canStage']);
		expect(guess('artist')).toEqual(['canLock', 'canMakeKey', 'canPromote', 'canStage']);
		expect(guess('member')).toEqual([]);
		for (const role of ['developer', 'admin', 'guest']) expect(guess(role, false)).toEqual([]);
		// Where guests may change files the server says so, and then a guest is offered it too.
		expect(offered(known('lore.stage'), { highestRole: 'guest', isRegistered: false })).toEqual(['canPromote', 'canStage']);
	});
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the rights are asked again when they may have changed', () => {
	function setup(answer: () => Promise<string[] | null>) {
		const scope = writable({ server: 'https://one.example', accountId: 7, role: 'member', guest: false });
		let asked = 0, news: () => void = () => {};
		const access = createMyLoreAccess({
			scope, token: (server) => `token-${server}`, waitMs: 0,
			load: () => { asked += 1; return answer(); },
			changes: (onChange) => { news = onChange; return () => { news = () => {}; }; }
		});
		const seen: MyLoreAccess[] = [];
		const stop = access.subscribe((value) => seen.push(value));
		return { scope, access, seen, stop, asked: () => asked, news: () => news() };
	}

	test('several signals make one question, and the old answer stays until the new one', async () => {
		let rights = ['lore.lock'];
		const one = setup(async () => rights);
		await settled();
		expect(get(one.access)).toEqual(known('lore.lock'));
		rights = ['lore.stage'];
		const asked = one.asked();
		one.seen.length = 0;
		for (let i = 0; i < 5; i += 1) one.news();
		await settled();
		expect(one.asked()).toBe(asked + 1);
		expect(one.seen).toEqual([known('lore.stage')]);
		// A new role of the same person: asked again, nothing blanked meanwhile.
		one.seen.length = 0;
		one.scope.update((scope) => ({ ...scope, role: 'developer' }));
		await settled();
		expect(one.seen.every((value) => value.state === 'known')).toBe(true);
		one.stop();
	});

	test('news about the person that changes no right asks nothing, and a late token is waited for', async () => {
		let token: string | null = null, asked = 0;
		const scope = writable({ server: 'https://one.example', accountId: 7, role: 'member', guest: false });
		const access = createMyLoreAccess({ scope, token: () => token, waitMs: 0, lateMs: 1, load: async () => { asked += 1; return ['lore.lock']; } });
		const stop = access.subscribe(() => {});
		await settled();
		expect([asked, get(access).state]).toEqual([0, 'loading']);
		token = 'here';
		await settled();
		expect([asked, get(access)]).toEqual([1, known('lore.lock')]);
		for (let i = 0; i < 20; i += 1) scope.update((held) => ({ ...held }));
		await settled();
		expect(asked).toBe(1);
		stop();
	});

	test('another account or server never keeps the answer of the one before', async () => {
		let answer: () => Promise<string[] | null> = async () => ['lore.admin'];
		const one = setup(() => answer());
		await settled();
		answer = () => new Promise(() => {});
		one.scope.update((scope) => ({ ...scope, accountId: 8 }));
		expect(get(one.access)).toEqual({ state: 'loading' });
		one.stop();
	});

	test('an older server, a failure at first, and a failure later', async () => {
		const older = setup(async () => null);
		const down = setup(async () => { throw new Error('down'); });
		let fails = false;
		const later = setup(async () => { if (fails) throw new Error('down'); return ['lore.lock']; });
		await settled();
		expect([get(older.access), get(down.access)]).toEqual([{ state: 'unknown' }, { state: 'unknown' }]);
		fails = true;
		later.news();
		await settled();
		expect(get(later.access)).toEqual(known('lore.lock'));
		for (const one of [older, down, later]) one.stop();
	});

	test('the store listens to the news of the server, and every Lore surface uses it', () => {
		const store = source('lore/myLoreAccess.ts');
		for (const event of ['lore-roles-changed', 'lore-roles-updated', 'connect', 'user-role-updated']) expect(store).toContain(`'${event}'`);
		for (const file of ['lore/LoreProjectWorkspace', 'lore/LoreCodePanel', 'FilesWorkspace', 'MessageList']) {
			const text = source(`components/${file}.svelte`);
			expect(text).toContain('loreControls(');
			expect(text).toContain('myLoreAccess');
		}
		const page = source('components/lore/LoreProjectWorkspace.svelte');
		expect(page).toContain('{#if may.canApprove}<div class="lw-acts">');
		expect(page).toContain('...(may.canLock ? [');
		expect(page).toContain('mayPublish={may.canStage}');
		expect(page).toContain('mayMakeKey={may.canMakeKey}');
		expect(page).toContain("{#if !isGuestAccount($currentUser)}<button type=\"button\" class=\"lw-side-item\" onclick={() => showTokens = true}>");
		expect(source('components/MessageList.svelte')).toContain('handlePromoteToLore={canPromoteToLore && roomLimits.canPromote ? handlePromoteToLore : undefined}');
	});
});
