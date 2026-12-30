import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const kept = new Map<string, string>();
const real = globalThis.localStorage;
beforeEach(() => {
	globalThis.localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) } as Storage;
	currentUser.set(MIRA);
	// What one test chose is not there in the next, neither in the page nor on the device.
	changeTransferSettings(usual);
	kept.clear();
});
afterEach(() => { globalThis.localStorage = real; });

const { currentUser } = await import('./presenceIdentity');
const { acceptsWithoutAsking, alwaysAcceptFrom, askAgainAbout, atOnce, changeTransferSettings, transferSettings } = await import('./transferSettings');
const MIRA = { id: 'socket-1', dbUserId: 1, username: 'mira' } as never;
const LENA = { id: 'socket-3', dbUserId: 3, username: 'lena' } as never;
const usual = { askEveryTime: true, autoAcceptTrusted: false, autoAcceptUsers: [], maxSimultaneousDownloads: 3, maxSimultaneousUploads: 3 };

describe('files that come without a question', () => {
	test('from nobody, from the people on the list, or from everybody', () => {
		const from = (change: object, size = 5) => ['user-2', 'user-3'].filter((person) => acceptsWithoutAsking({ ...usual, ...change }, person, size));
		expect(from({})).toEqual([]);
		expect(from({ autoAcceptUsers: ['user-2'] })).toEqual([]);
		expect(from({ autoAcceptUsers: ['user-2'], autoAcceptTrusted: true })).toEqual(['user-2']);
		expect(from({ askEveryTime: false })).toEqual(['user-2', 'user-3']);
		// Above 500 MB always with a question, whoever it is and whatever was chosen.
		const big = 500 * 1024 * 1024;
		expect([from({ askEveryTime: false }, big), from({ askEveryTime: false }, big + 1), from({ autoAcceptUsers: ['user-2'], autoAcceptTrusted: true }, big + 1)]).toEqual([['user-2', 'user-3'], [], []]);
	});

	test('one more person does not bring back the others from a list that was switched off', () => {
		alwaysAcceptFrom('user-2');
		alwaysAcceptFrom('user-3');
		expect(get(transferSettings).autoAcceptUsers).toEqual(['user-2', 'user-3']);
		changeTransferSettings({ autoAcceptTrusted: false });
		alwaysAcceptFrom('user-4');
		expect(get(transferSettings)).toMatchObject({ autoAcceptTrusted: true, autoAcceptUsers: ['user-4'] });
	});

	test('what somebody chose belongs to them, on this server', () => {
		alwaysAcceptFrom('user-2');
		alwaysAcceptFrom('user-2');
		changeTransferSettings({ maxSimultaneousUploads: 5 });
		const mine = { ...usual, autoAcceptTrusted: true, autoAcceptUsers: ['user-2'], maxSimultaneousUploads: 5 };
		expect(get(transferSettings)).toEqual(mine);
		currentUser.set(LENA);
		expect(get(transferSettings)).toEqual(usual);
		changeTransferSettings({ askEveryTime: false });
		currentUser.set(MIRA);
		expect(get(transferSettings)).toEqual(mine);
		askAgainAbout('user-2');
		expect(get(transferSettings).autoAcceptUsers).toEqual([]);
		expect(kept.size).toBe(2);
	});

	test('nobody stops being asked by something odd that was kept, or by the switch that did nothing before', () => {
		kept.set('wabi-transfer-settings', JSON.stringify({ ...usual, askEveryTime: false }));
		changeTransferSettings({});
		const [key] = [...kept.keys()].filter((name) => name !== 'wabi-transfer-settings');
		currentUser.set(LENA);
		expect(get(transferSettings)).toEqual(usual);
		for (const odd of ['{', '7', '[]', 'null', '{"askEveryTime":0,"autoAcceptUsers":"user-2","maxSimultaneousDownloads":"many"}', '{"askEveryTime":null,"autoAcceptUsers":[2,null],"maxSimultaneousUploads":null}']) {
			kept.set(key.replace(/1\]$/, '3]'), odd);
			currentUser.set(MIRA);
			currentUser.set(LENA);
			expect(get(transferSettings)).toEqual(usual);
		}
		expect([atOnce(0), atOnce(2.9), atOnce(99), atOnce(NaN)]).toEqual([1, 2, 10, 3]);
	});
});
