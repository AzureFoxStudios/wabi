import { describe, expect, test } from 'bun:test';
import { createHostedCommunity, rememberSharedAddress, restoreHostedSnapshot, sharedAddress } from './desktopHostFlow';
import { PlainProblem } from './hosting/plainProblem';
import type { HostCommand, HostStatus } from './hosting/status';

const fresh: HostStatus = {
	running: false, ready: false, setupRequired: null, localUrl: null, sharing: 'local', byItself: false, error: null,
	dataDirectory: '/profile/community', logDirectory: '/profile/logs', backupIds: [], binaryAvailable: true,
	buildRevision: 'test', testBuild: true, communityName: '', hasCommunity: false, serverId: null
};
const ready = { ...fresh, running: true, ready: true, setupRequired: true, localUrl: 'http://127.0.0.1:3001', hasCommunity: true };
const input = { communityName: '  Our community  ', username: '  owner  ', password: 'unique-password' };
/** Which of the app's sentences somebody reads. */
const told = (action: Promise<unknown>) => action.then(() => 'nothing', (cause: unknown) => cause instanceof PlainProblem ? cause.text : `raw: ${cause}`);

describe('desktop owner onboarding', () => {
	test('validates owner input before starting any process', async () => {
		const calls: string[] = [];
		const command: HostCommand = async name => { calls.push(name); throw new Error('must not start'); };
		for (const [bad, text] of [
			[{ communityName: ' ' }, 'host_page.problem_place_name'], [{ username: ' ' }, 'join_page.problem_name'],
			// The server takes 32 characters; an emoji is one.
			[{ username: 'a'.repeat(33) }, 'join_page.problem_name'], [{ password: 'seven77' }, 'join_page.problem_password_short'],
			[{ starterChannels: [{ name: ' ', kind: 'text' }] }, 'host_page.problem_rooms']
		] as Array<[Partial<Parameters<typeof createHostedCommunity>[1]>, string]>) expect(await told(createHostedCommunity(command, { ...input, ...bad }))).toBe(text);
		expect(calls).toEqual([]);
		expect(await told(createHostedCommunity(command, { ...input, username: '🦊'.repeat(32) }))).toContain('must not start');
	});
	test('the permanent @name goes along when there is one, so the server does not make one up', async () => {
		const sent: unknown[] = [];
		const command: HostCommand = async <T>(name: string, args?: Record<string, unknown>) => { if (name === 'host_account') sent.push(args?.handle); return ready as T; };
		await createHostedCommunity(command, { ...input, username: 'María José', handle: 'mariajose' });
		await createHostedCommunity(command, input);
		expect(sent).toEqual(['mariajose', undefined]);
	});
	test('only registers after real ready status; passes name and credentials to native', async () => {
		const calls: Array<[string, Record<string, unknown> | undefined]> = [];
		const account = { accessToken: 'access', refreshToken: 'refresh', user: { id: 1, username: 'owner' } };
		const command: HostCommand = async <T>(name: string, args?: Record<string, unknown>) => { calls.push([name, args]); return (name === 'host_start' ? ready : account) as T; };
		const result = await createHostedCommunity(command, input);
		expect(calls).toEqual([['host_start', undefined], ['host_account', { communityName: 'Our community', username: 'owner', password: input.password, register: true }]]);
		expect(result).toEqual({ host: ready, account });
	});
	test('not ready, failed, unknown setup and existing owner never reach registration', async () => {
		for (const status of [{ ...ready, ready: false }, { ...ready, ready: false, error: 'Port in use' }, { ...ready, setupRequired: null }, { ...ready, setupRequired: false }]) {
			const calls: string[] = [];
			const command: HostCommand = async <T>(name: string) => { calls.push(name); return status as T; };
			await expect(createHostedCommunity(command, input)).rejects.toThrow();
			expect(calls).toEqual(['host_start']);
		}
	});
	test('native startup failure does not retry, stop, reset or claim owner', async () => {
		const calls: string[] = [];
		const command: HostCommand = async name => { calls.push(name); throw new Error('Storage incomplete; files preserved'); };
		await expect(createHostedCommunity(command, input)).rejects.toThrow('files preserved');
		expect(calls).toEqual(['host_start']);
	});
});

describe('the address friends were given', () => {
	const memory = () => { const kept = new Map<string, string>(); return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }; };
	const own = { ...ready, serverId: 'a' };
	test('is known again after a restart, and only for this community', () => {
		const store = memory();
		expect(sharedAddress(store, own)).toBeNull();
		rememberSharedAddress(store, own, ''); // just made: nobody was let in
		expect(sharedAddress(store, own)).toBe('');
		rememberSharedAddress(store, own, 'http://192.168.1.23:3001');
		expect(sharedAddress(store, own)).toBe('http://192.168.1.23:3001');
		expect(sharedAddress(store, { ...own, serverId: 'b' })).toBeNull();
		expect(sharedAddress(store, { ...own, serverId: null })).toBeNull();
		expect(sharedAddress(store, null)).toBeNull();
	});
	test('a store that is damaged or shut never stops the page', () => {
		expect(sharedAddress({ getItem: () => '{', setItem: () => {} }, own)).toBeNull();
		expect(sharedAddress({ getItem: () => { throw new Error('shut'); }, setItem: () => {} }, own)).toBeNull();
		rememberSharedAddress({ getItem: () => null, setItem: () => { throw new Error('full'); } }, own, 'http://192.168.1.23:3001');
	});
});

describe('desktop snapshot restore', () => {
	test('a restore forgets the window\'s sign-in for the old and new address (owner answer 42)', async () => {
		const calls: Array<[string, Record<string, unknown> | undefined]> = [];
		const restored = { ...ready, setupRequired: false, localUrl: 'http://127.0.0.1:3002' };
		const command: HostCommand = async <T>(name: string, args?: Record<string, unknown>) => { calls.push([name, args]); return restored as T; };
		const cleared: string[] = [];
		const result = await restoreHostedSnapshot(command, '20261211-1', 'http://127.0.0.1:3001', url => cleared.push(url));
		expect(calls).toEqual([['host_restore', { id: '20261211-1', confirm: true }]]);
		expect(result).toBe(restored);
		expect(cleared.sort()).toEqual(['http://127.0.0.1:3001', 'http://127.0.0.1:3002']);
	});
	test('a restore that returns an error still forgets the sign-in; a refused call keeps it', async () => {
		const cleared: string[] = [];
		const failed = { ...ready, error: 'Startup failed' };
		await restoreHostedSnapshot(async <T>() => failed as T, '1', ready.localUrl, url => cleared.push(url));
		expect(cleared).toEqual([ready.localUrl]);
		cleared.length = 0;
		await expect(restoreHostedSnapshot(async () => { throw new Error('Invalid snapshot identifier'); }, 'x', ready.localUrl, url => cleared.push(url))).rejects.toThrow('Invalid snapshot');
		expect(cleared).toEqual([]);
	});
});
