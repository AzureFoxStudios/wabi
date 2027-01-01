import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const OLD = 'wabi.pinDms.pinnedConversationIds';
const before = JSON.stringify(['dm-user-1-user-2', 'group-a']);
const kept = new Map<string, string>([[OLD, before]]);
let full = false;
globalThis.localStorage = {
	getItem: (key: string) => kept.get(key) ?? null,
	setItem: (key: string, value: string) => { if (full) throw new DOMException('full', 'QuotaExceededError'); kept.set(key, value); }
} as unknown as Storage;
const page = new EventTarget();
(globalThis as { window?: unknown }).window = page;

const account = writable('');
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('./stickers/preferences', () => ({ expressionScope: account }));
const { pinnedDmIdsStore, setPinnedDm, togglePinnedDm } = await import('./pinDms');

const shown = () => get(pinnedDmIdsStore);

test('before it is known who is signed in, no pin is shown and none is written', () => {
	expect(shown()).toEqual([]);
	expect([...kept]).toEqual([[OLD, before]]);
});

test('every account has its own pins, and starts with the ones that were on this device', () => {
	account.set('home, 1');
	expect(shown()).toEqual(['dm-user-1-user-2', 'group-a']);
	setPinnedDm('group-a', false);
	expect(shown()).toEqual(['dm-user-1-user-2']);

	// Signed out: an empty list is on screen for a moment. It must not be kept.
	account.set('');
	expect(shown()).toEqual([]);

	account.set('club, 1');
	expect(shown()).toEqual(['dm-user-1-user-2', 'group-a']);
	togglePinnedDm('group-b');

	account.set('home, 1');
	expect(shown()).toEqual(['dm-user-1-user-2']);
	account.set('club, 1');
	expect(shown()).toEqual(['dm-user-1-user-2', 'group-a', 'group-b']);
	expect(kept.get(OLD)).toBe(before);
});

test('somebody who took every pin away does not get the old ones back', () => {
	account.set('home, 1');
	setPinnedDm('dm-user-1-user-2', false);
	account.set('');
	account.set('home, 1');
	expect(shown()).toEqual([]);
});

test('two windows of one device do not throw away each other’s pins', () => {
	account.set('two windows');
	const mine = `${OLD}.v2.two windows`;
	kept.set(mine, JSON.stringify(['dm-anna']));
	account.set('');
	account.set('two windows');
	expect(shown()).toEqual(['dm-anna']);
	// The other window pins Lena. This one has not heard of it yet and pins Max.
	kept.set(mine, JSON.stringify(['dm-anna', 'dm-lena']));
	setPinnedDm('dm-max', true);
	expect(JSON.parse(kept.get(mine)!)).toEqual(['dm-anna', 'dm-lena', 'dm-max']);
	expect(shown()).toEqual(['dm-anna', 'dm-lena', 'dm-max']);
	// And what the other one does next shows up here by itself, but not what belongs to another account.
	kept.set(mine, JSON.stringify(['dm-lena', 'dm-max']));
	page.dispatchEvent(Object.assign(new Event('storage'), { key: `${OLD}.v2.somebody else` }));
	expect(shown()).toEqual(['dm-anna', 'dm-lena', 'dm-max']);
	page.dispatchEvent(Object.assign(new Event('storage'), { key: mine }));
	expect(shown()).toEqual(['dm-lena', 'dm-max']);
});

test('on a device that keeps nothing more, pins hold until the page closes', () => {
	account.set('full device');
	full = true;
	setPinnedDm('dm-lena', true);
	setPinnedDm('dm-max', true);
	expect(shown().slice(-2)).toEqual(['dm-lena', 'dm-max']);
	full = false;
	setPinnedDm('dm-lena', false);
	expect(shown()).toContain('dm-max');
	expect(shown()).not.toContain('dm-lena');
});
