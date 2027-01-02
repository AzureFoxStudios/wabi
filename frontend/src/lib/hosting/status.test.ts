import { describe, expect, test } from 'bun:test';
import { firstHostStep, hasOwnPlace, hostState, opensWithHosting, shouldOpenHosting, type HostStatus } from './status';

const fresh: HostStatus = {
	running: false, ready: false, setupRequired: null, localUrl: null, sharing: 'local', byItself: false, error: null,
	dataDirectory: '/profile/community', logDirectory: '/profile/logs', backupIds: [], binaryAvailable: true,
	buildRevision: 'test', testBuild: true, communityName: null, hasCommunity: false, serverId: null
};
const ready = { ...fresh, running: true, ready: true, setupRequired: true, localUrl: 'http://127.0.0.1:3001', hasCommunity: true };

describe('desktop existing navigation and status', () => {
	test('fresh install and selected stopped local profile show community chooser', () => {
		expect(shouldOpenHosting(null, fresh)).toBe(true);
		expect(shouldOpenHosting(ready.localUrl, { ...ready, running: false, ready: false, setupRequired: null })).toBe(true);
		expect(shouldOpenHosting(ready.localUrl, ready)).toBe(true);
	});
	test('ready configured community and unrelated saved server preserve normal scoped navigation', () => {
		expect(shouldOpenHosting(ready.localUrl, { ...ready, setupRequired: false })).toBe(false);
		expect(shouldOpenHosting('https://another.example', { ...ready, running: false, ready: false })).toBe(false);
	});
	test('the app waits for a place that opens by itself, but not for minutes', async () => {
		const never = () => new Promise<HostStatus>(() => {});
		const open = async () => ({ ...ready, setupRequired: false });
		const broken = () => Promise.reject(new Error('no answer'));
		const asked = (url: string | null, far: boolean, status: () => Promise<HostStatus>) => opensWithHosting(url, far, status, 20);
		expect(await asked(ready.localUrl, false, open)).toBe(false);
		expect(await asked(ready.localUrl, false, never)).toBe(true);
		expect(await asked(ready.localUrl, false, broken)).toBe(false);
		// Somewhere else, and a place in another house behind an address of this computer.
		expect(await asked('https://another.example', false, never)).toBe(false);
		expect(await asked('http://127.0.0.1:20222', true, never)).toBe(false);
		expect(await asked(null, false, never)).toBe(true);
	});
	test('exposes four honest lifecycle states', () => {
		expect(hostState(fresh)).toBe('stopped');
		expect(hostState(fresh, true)).toBe('starting');
		expect(hostState({ ...ready, ready: false })).toBe('starting');
		expect(hostState(ready)).toBe('ready');
		expect(hostState({ ...fresh, error: 'Cannot open storage' })).toBe('failed');
	});
});

describe('which screen the hosting page begins with', () => {
	const own = { ...ready, setupRequired: false, communityName: 'Kitchen table', serverId: 'a' };
	const shut = { ...own, running: false, ready: false, setupRequired: null };
	test('nothing here yet, or a set-up that was interrupted', () => {
		expect(firstHostStep(fresh, '', null)).toBe('start');
		expect(firstHostStep(fresh, 'invite', null)).toBe('start');
		expect(firstHostStep(ready, '', null)).toBe('make');
		expect(firstHostStep({ ...shut, communityName: null }, '', null)).toBe('start');
	});
	test('files without an owner are no place yet', () => {
		expect(hasOwnPlace(fresh)).toBe(false);
		expect(hasOwnPlace(ready)).toBe(false);
		expect(hasOwnPlace({ ...shut, communityName: null })).toBe(false);
		expect(hasOwnPlace(shut)).toBe(true);
		expect(hasOwnPlace({ ...own, communityName: null })).toBe(true);
		// The owner emptied its name in the settings: it is still theirs.
		expect(hasOwnPlace({ ...shut, communityName: null }, true)).toBe(true);
		expect(firstHostStep({ ...shut, communityName: null }, '', shut.localUrl, true)).toBe('closed');
		expect(hasOwnPlace({ ...shut, setupRequired: true }, true)).toBe(false);
	});
	test('after the computer was off, it says first that nobody gets in', () => {
		expect(firstHostStep(shut, '', null)).toBe('closed');
		expect(firstHostStep(shut, '', shut.localUrl)).toBe('closed');
		expect(firstHostStep(shut, 'invite', 'https://another.example')).toBe('closed');
		expect(firstHostStep(shut, '', 'https://another.example')).toBe('start');
		expect(firstHostStep(shut, 'settings', shut.localUrl)).toBe('settings');
	});
	test('while it runs, an invitation asks for the Wi-Fi only when that is still shut', () => {
		expect(firstHostStep(own, '', own.localUrl)).toBe('start');
		expect(firstHostStep(own, 'invite', own.localUrl)).toBe('wifi');
		expect(firstHostStep({ ...own, sharing: 'lan' }, 'invite', own.localUrl)).toBe('code');
		expect(firstHostStep({ ...own, sharing: 'away' }, 'invite', own.localUrl)).toBe('code');
	});
});

test('the start page loads this file first of all, so it names no text of the hosting page', async () => {
	expect(await Bun.file(new URL('./status.ts', import.meta.url)).text()).not.toContain("'host_page.");
});
